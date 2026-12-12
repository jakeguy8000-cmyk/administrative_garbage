import { guard, int, loadGuardrails, raiseAlert, silentNotifier, type Db, type Notifier } from "@ds/core";
import type { CjOrderResult, SupplierApi } from "../cj/client.js";

export type RouteOutcome = "placed" | "awaiting_funds" | "held" | "retry" | "skipped";

interface OrderRow {
  id: string;
  status: string;
  customer_email: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  ship_country: string;
  shipping_address: Record<string, string | null> | null;
  fulfillment_attempts: number;
}

interface ItemRow {
  qty: number;
  unit_landed_cents_snapshot: string;
  landed_cost_cents: string;
  supplier_variant_id: string;
  freight_method: string | null;
  supplier_id: string;
  warehouse_country: string | null;
}

/** Guard denials that mean "wait for money or for Jake to switch fulfillment on", not "something is wrong". */
const WAIT_REASONS = new Set(["insufficient_supplier_funds", "over_daily_supplier_cap", "no_cash_snapshot", "kill_switch"]);

async function hold(db: Db, orderId: string, reason: string, notifier: Notifier) {
  await db.query("update orders set status = 'held', hold_reason = $2, updated_at = now() where id = $1", [orderId, reason]);
  await raiseAlert(db, { severity: "warning", kind: "order_held", message: `Order ${orderId.slice(0, 8)} held: ${reason}`, orderId }, notifier);
}

/**
 * Sends one paid order to CJ (CLAUDE.md section 7): hold checks, then the cash gate inside
 * guard(), then CJ's createOrder with payment from the CJ balance.
 */
export async function routeOrder(
  db: Db,
  cj: Required<Pick<SupplierApi, "createOrder">>,
  orderId: string,
  notifier: Notifier = silentNotifier,
): Promise<RouteOutcome> {
  const g = await loadGuardrails(db);
  const o = (await db.query<OrderRow>(
    `select id, status, customer_email, customer_name, customer_phone, ship_country, shipping_address, fulfillment_attempts
       from orders where id = $1`,
    [orderId],
  )).rows[0];
  if (!o || !["paid", "awaiting_funds"].includes(o.status)) return "skipped";

  const items = (await db.query<ItemRow>(
    `select oi.qty, oi.unit_landed_cents_snapshot, v.landed_cost_cents, v.supplier_variant_id, v.freight_method,
            p.supplier_id, s.warehouse_country
       from order_items oi join product_variants v on v.id = oi.variant_id
       join products p on p.id = v.product_id join suppliers s on s.id = p.supplier_id
      where oi.order_id = $1`,
    [orderId],
  )).rows;
  if (items.length === 0) {
    await hold(db, orderId, "order has no items", notifier);
    return "held";
  }

  // Hold checks run on every attempt: costs can move while an order waits for funds.
  const addr = o.shipping_address;
  if (!g.allowedShipCountries.includes(o.ship_country.toUpperCase())) {
    await hold(db, orderId, `ships to ${o.ship_country}, outside the target markets`, notifier);
    return "held";
  }
  if (!addr || !addr.line1 || !addr.city || !o.customer_name) {
    await hold(db, orderId, "shipping address is incomplete", notifier);
    return "held";
  }
  let estimate = 0;
  for (const it of items) {
    const now = int(it.landed_cost_cents);
    const then = int(it.unit_landed_cents_snapshot);
    if (now * 100 > then * 110) {
      await hold(db, orderId, `landed cost rose more than 10% since payment ($${(then / 100).toFixed(2)} to $${(now / 100).toFixed(2)})`, notifier);
      return "held";
    }
    estimate += now * it.qty;
  }
  if (estimate > g.maxSingleOrderCogsCents) {
    await hold(db, orderId, `order cost $${(estimate / 100).toFixed(2)} is over the single-order cap`, notifier);
    return "held";
  }
  const methods = new Set(items.map((i) => i.freight_method));
  const origins = new Set(items.map((i) => i.warehouse_country ?? "CN"));
  const suppliers = new Set(items.map((i) => i.supplier_id));
  if (methods.size !== 1 || methods.has(null) || origins.size !== 1 || suppliers.size !== 1) {
    await hold(db, orderId, "items ship by different methods or from different warehouses", notifier);
    return "held";
  }

  let result;
  try {
    result = await guard<CjOrderResult>(
      db,
      { kind: "supplier_payment", amountCents: estimate, orderId, idempotencyKey: `cj-order-${orderId}` },
      () =>
        cj.createOrder({
          orderNumber: orderId,
          logisticName: [...methods][0]!,
          fromCountryCode: [...origins][0]!,
          products: items.map((i) => ({ vid: i.supplier_variant_id, quantity: i.qty })),
          shipping: {
            countryCode: o.ship_country,
            country: o.ship_country,
            province: addr.state ?? "",
            city: addr.city!,
            address: addr.line1!,
            address2: addr.line2 ?? undefined,
            zip: addr.postal_code ?? undefined,
            name: o.customer_name!,
            phone: o.customer_phone ?? undefined,
            email: o.customer_email ?? undefined,
          },
        }),
      { notifier },
    );
  } catch (err) {
    const attempts = o.fulfillment_attempts + 1;
    await db.query("update orders set fulfillment_attempts = $2, hold_reason = $3, updated_at = now() where id = $1", [
      orderId,
      attempts,
      `CJ order failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500),
    ]);
    if (attempts >= 3) {
      await hold(db, orderId, `CJ rejected the order ${attempts} times: ${String(err)}`.slice(0, 500), notifier);
      return "held";
    }
    return "retry";
  }

  if (result.status === "denied") {
    if (WAIT_REASONS.has(result.reason)) {
      await db.query("update orders set status = 'awaiting_funds', hold_reason = $2, updated_at = now() where id = $1", [orderId, result.detail]);
      return "awaiting_funds";
    }
    await hold(db, orderId, `${result.reason}: ${result.detail}`, notifier);
    return "held";
  }
  if (result.status === "duplicate") {
    // The ledger shows a payment but the order was never marked placed: a human must reconcile with CJ.
    await hold(db, orderId, "a supplier payment is already recorded for this order; check it in CJ before releasing", notifier);
    return "held";
  }

  const r = result.result;
  await db.query(
    `update orders set status = 'placed', supplier_order_id = $2, supplier_id = $3, cogs_cents = $4, shipping_cost_cents = $5,
            placed_at = now(), hold_reason = null, updated_at = now() where id = $1`,
    [orderId, r.cjOrderId, [...suppliers][0], r.productAmountCents, r.postageAmountCents],
  );
  if (r.orderAmountCents * 100 > estimate * 110) {
    await raiseAlert(db, {
      severity: "warning",
      kind: "supplier_charge_above_estimate",
      message: `CJ charged $${(r.orderAmountCents / 100).toFixed(2)} for order ${orderId.slice(0, 8)}, estimate was $${(estimate / 100).toFixed(2)}`,
      orderId,
    }, notifier);
  }
  return "placed";
}

/**
 * Works the queue oldest first. It stops at the first order that has to wait for funds,
 * so a later, cheaper order never jumps ahead of an earlier customer.
 */
export async function processFulfillmentQueue(
  db: Db,
  cj: Required<Pick<SupplierApi, "createOrder">>,
  notifier: Notifier = silentNotifier,
  limit = 20,
): Promise<Record<RouteOutcome, number>> {
  const counts: Record<RouteOutcome, number> = { placed: 0, awaiting_funds: 0, held: 0, retry: 0, skipped: 0 };
  const { rows } = await db.query<{ id: string }>(
    "select id from orders where status in ('paid', 'awaiting_funds') order by paid_at, id limit $1",
    [limit],
  );
  for (const r of rows) {
    const out = await routeOrder(db, cj, r.id, notifier);
    counts[out]++;
    if (out === "awaiting_funds") break;
  }
  return counts;
}
