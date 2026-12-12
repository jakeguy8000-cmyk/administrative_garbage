import { unitEconomics, unitPriceForQty } from "@ds/pricing";
import { int, loadGuardrails, loadSystemState, type Db } from "@ds/core";
import type { StripeApi } from "../stripe/client.js";

export interface CartItem {
  sku: string;
  qty: number;
}

export interface CheckoutRequest {
  items: CartItem[];
  email?: string;
  channel?: string;
  utm?: Record<string, string>;
}

export type CheckoutResult =
  | { status: "ok"; orderId: string; url: string; totalCents: number }
  | { status: "closed"; reason: "trading_off" | "queue_full"; message: string }
  | { status: "invalid"; reason: string; message: string; sku?: string };

interface Row {
  variant_id: string;
  sku: string;
  title: string;
  options: Record<string, string>;
  price_cents: string;
  landed_cost_cents: string;
  supplier_stock: number;
  safety_stock: number;
  ship_days_max: number | null;
  freight_checked_at: Date | null;
}

const invalid = (reason: string, message: string, sku?: string): CheckoutResult => ({ status: "invalid", reason, message, sku });

/**
 * Starts a Stripe Checkout for a cart (loop 4 entry point). Every price is recomputed here
 * from the database: the browser only sends SKUs and quantities. The cart must clear the
 * margin lock, stock, order-size cap and the cash-queue promise check before Stripe is called.
 */
export async function startCheckout(
  db: Db,
  stripe: Required<Pick<StripeApi, "createCheckoutSession">>,
  req: CheckoutRequest,
  cfg: { storeUrl: string },
): Promise<CheckoutResult> {
  const g = await loadGuardrails(db);
  const state = await loadSystemState(db);
  if (!state.tradingEnabled) {
    return { status: "closed", reason: "trading_off", message: "The store is not taking orders right now. Join the waitlist and we will email you." };
  }

  // Validate and merge the cart.
  if (!Array.isArray(req.items) || req.items.length === 0) return invalid("empty_cart", "Your cart is empty.");
  const qtyBySku = new Map<string, number>();
  for (const it of req.items) {
    if (typeof it?.sku !== "string" || !Number.isSafeInteger(it.qty) || it.qty < 1) return invalid("bad_item", "A cart item is not valid.");
    qtyBySku.set(it.sku, (qtyBySku.get(it.sku) ?? 0) + it.qty);
  }
  if (qtyBySku.size > g.checkoutMaxLines) return invalid("too_many_lines", `At most ${g.checkoutMaxLines} different items per order.`);
  for (const [sku, q] of qtyBySku) {
    if (q > g.checkoutMaxQty) return invalid("too_many_units", `At most ${g.checkoutMaxQty} of one item per order.`, sku);
  }
  const email = req.email?.trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return invalid("bad_email", "That email address does not look right.");

  const { rows } = await db.query<Row>(
    `select v.id variant_id, v.sku, p.title, v.options, v.price_cents, v.landed_cost_cents, v.supplier_stock,
            v.safety_stock, v.ship_days_max, v.freight_checked_at
       from product_variants v join products p on p.id = v.product_id
      where v.sku = any($1) and p.status = 'published' and v.is_purchasable`,
    [[...qtyBySku.keys()]],
  );
  const bySku = new Map(rows.map((r) => [r.sku, r]));

  const lines: { row: Row; qty: number; unit: number }[] = [];
  let subtotal = 0;
  let estCogs = 0;
  let cartShipDays = 0;
  for (const [sku, qty] of qtyBySku) {
    const r = bySku.get(sku);
    if (!r) return invalid("unavailable", "One of these items just sold out.", sku);
    if (r.supplier_stock - qty < r.safety_stock) return invalid("unavailable", "We do not have that many in stock.", sku);
    if (r.ship_days_max === null || r.freight_checked_at === null) return invalid("unavailable", "This item is not ready to ship yet.", sku);
    const price = int(r.price_cents);
    const landed = int(r.landed_cost_cents);
    const unit = unitPriceForQty(price, landed, qty, g.bundleTiers, g);
    // Defense in depth: the database already refuses a below-floor price.
    const e = unitEconomics(unit, landed, g);
    if (!e.meetsGross || !e.meetsNet) return invalid("unavailable", "This item is not available right now.", sku);
    lines.push({ row: r, qty, unit });
    subtotal += unit * qty;
    estCogs += landed * qty;
    cartShipDays = Math.max(cartShipDays, r.ship_days_max);
  }
  if (estCogs > g.maxSingleOrderCogsCents) {
    return invalid("order_too_large", "This order is too large for one shipment. Please split it into smaller orders.");
  }

  // Cash queue: if the oldest order waiting for supplier funds plus handling and transit would
  // break the delivery promise, close checkout rather than take money we cannot fulfil in time.
  const q = await db.query<{ days: string | null }>(
    "select extract(epoch from now() - min(paid_at)) / 86400 days from orders where status = 'awaiting_funds'",
  );
  const waitingDays = q.rows[0]?.days == null ? 0 : Math.ceil(Number(q.rows[0].days));
  if (waitingDays + g.handlingDays + cartShipDays > g.promiseShipDays) {
    return {
      status: "closed",
      reason: "queue_full",
      message: "We are catching up on orders and cannot promise on-time delivery right now. Join the waitlist and we will email you.",
    };
  }

  const order = await db.tx(async (t) => {
    const o = await t.query<{ id: string }>(
      `insert into orders (customer_email, ship_country, status, channel, utm, subtotal_cents, total_cents, estimated_cogs_cents)
       values ($1, 'US', 'pending_payment', $2, $3, $4, $4, $5) returning id`,
      [email ?? null, req.channel ?? null, JSON.stringify(req.utm ?? {}), subtotal, estCogs],
    );
    const id = o.rows[0]!.id;
    for (const l of lines) {
      await t.query(
        `insert into order_items (order_id, variant_id, qty, unit_price_cents, unit_landed_cents_snapshot, bundle_key)
         values ($1, $2, $3, $4, $5, $6)`,
        [id, l.row.variant_id, l.qty, l.unit, int(l.row.landed_cost_cents), l.unit < int(l.row.price_cents) ? `qty${l.qty}` : null],
      );
    }
    return id;
  });

  const base = cfg.storeUrl.replace(/\/$/, "");
  try {
    const session = await stripe.createCheckoutSession({
      orderId: order,
      lines: lines.map((l) => ({
        sku: l.row.sku,
        quantity: l.qty,
        unitAmountCents: l.unit,
        name: [l.row.title, ...Object.values(l.row.options ?? {})].join(" / ").slice(0, 250),
      })),
      successUrl: `${base}/thanks/?order=${order}`,
      cancelUrl: `${base}/cart/`,
      allowedCountries: g.allowedShipCountries,
      customerEmail: email,
      expiresAt: Math.floor(Date.now() / 1000) + 30 * 60 + 60,
      recovery: g.cartRecoveryEnabled,
    });
    await db.query("update orders set stripe_checkout_session_id = $2 where id = $1", [order, session.id]);
    return { status: "ok", orderId: order, url: session.url, totalCents: subtotal };
  } catch (err) {
    await db.query("update orders set status = 'cancelled', hold_reason = $2 where id = $1", [order, "stripe session failed"]);
    throw err;
  }
}

export async function joinWaitlist(db: Db, email: string, productId: string | null): Promise<boolean> {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return false;
  await db.query(
    "insert into waitlist (email, product_id) values ($1, $2) on conflict (email, product_id) do nothing",
    [email.trim().toLowerCase(), productId],
  );
  return true;
}
