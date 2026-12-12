import { beforeEach, describe, expect, it } from "vitest";
import { checkDailyLoss, checkDisputeRate, checkStaleSuppliers, loadGuardrails, loadSystemState, resetSwitches } from "@ds/core";
import { ingestFees, rollupDailyPnl, takeCashSnapshot } from "../src/jobs/pnl.js";
import type { StripeApi } from "../src/stripe/client.js";
import { seedCatalog, setSwitches, useTestDb } from "../../../packages/core/test/helpers.js";

const t = useTestDb();
const P1 = "00000000-0000-0000-0000-0000000000b1";
const P2 = "00000000-0000-0000-0000-0000000000b2";

async function vid(sku: string): Promise<string> {
  const { rows } = await t.db().query<{ id: string }>("select id from product_variants where sku = $1", [sku]);
  return rows[0]!.id;
}

/** An order with lines [{sku, qty, price}], paid at `paidAt` (ISO, UTC). */
async function order(paidAt: string, lines: { sku: string; qty: number; price: number }[], costs: { cogs: number; ship: number; fee: number; tax?: number }) {
  const subtotal = lines.reduce((s, l) => s + l.qty * l.price, 0);
  const tax = costs.tax ?? 0;
  const { rows } = await t.db().query<{ id: string }>(
    `insert into orders (customer_email, ship_country, status, subtotal_cents, tax_cents, total_cents, cogs_cents,
                         shipping_cost_cents, processing_fee_cents, paid_at, stripe_payment_intent_id)
     values ('c@example.com', 'US', 'placed', $1, $2, $3, $4, $5, $6, $7, $8) returning id`,
    [subtotal, tax, subtotal + tax, costs.cogs, costs.ship, costs.fee, paidAt, `pi_${Math.random()}`],
  );
  for (const l of lines) {
    await t.db().query(
      "insert into order_items (order_id, variant_id, qty, unit_price_cents, unit_landed_cents_snapshot) values ($1, $2, $3, $4, 1200)",
      [rows[0]!.id, await vid(l.sku), l.qty, l.price],
    );
  }
  return rows[0]!.id;
}

describe("daily P&L rollup", () => {
  beforeEach(async () => {
    const db = t.db();
    await db.query("delete from daily_pnl; delete from refunds; delete from disputes; delete from order_items; delete from alerts; delete from orders; delete from ad_metrics; delete from ad_campaigns; delete from product_variants; delete from products");
    await seedCatalog(db, [{ sku: "A", vid: "V1", costCents: 800, shipCents: 400, priceCents: 3499 }]);
    await seedCatalog(db, [{ sku: "B", vid: "V2", costCents: 500, shipCents: 300, priceCents: 1999 }], { id: P2, pid: "CJ-PID-2", status: "published" });
  });

  it("splits a mixed order by line share and nets out every cost", async () => {
    // 2026-12-10 15:00 UTC is 10:00 in New York, inside Dec 10 store time.
    await order("2026-12-10T15:00:00Z", [{ sku: "A", qty: 1, price: 3499 }, { sku: "B", qty: 1, price: 1999 }], { cogs: 1300, ship: 700, fee: 189, tax: 400 });
    const camp = await t.db().query<{ id: string }>(
      "insert into ad_campaigns (platform, external_campaign_id, product_id) values ('meta', 'c1', $1) returning id", [P1]);
    await t.db().query("insert into ad_metrics (ad_campaign_id, product_id, bucket_start, spend_cents) values ($1, $2, '2026-12-10T16:00:00Z', 500)", [camp.rows[0]!.id, P1]);

    await rollupDailyPnl(t.db(), "2026-12-10");
    const { rows } = await t.db().query<any>(
      `select product_id, orders_count, revenue_cents::int rev, cogs_cents::int cogs, shipping_cost_cents::int ship,
              processing_fee_cents::int fee, ad_spend_cents::int ads, net_profit_cents::int net
         from daily_pnl order by product_id nulls last`);
    const a = rows.find((r) => r.product_id === P1);
    const b = rows.find((r) => r.product_id === P2);
    const store = rows.find((r) => r.product_id === null);
    // A's share = 3499 / 5498 = 63.64%
    expect(a).toMatchObject({ orders_count: 1, rev: 3499, cogs: 827, ship: 445, fee: 120, ads: 500 });
    expect(b).toMatchObject({ orders_count: 1, rev: 1999, cogs: 473, ship: 255, fee: 69, ads: 0 });
    // Tax is excluded from revenue; the store row adds up the products and counts the order once.
    expect(store).toMatchObject({ orders_count: 1, rev: 5498, cogs: 1300, ship: 700, fee: 189, ads: 500 });
    expect(store.net).toBe(5498 - 1300 - 700 - 189 - 500);
  });

  it("uses the store's time zone for day boundaries", async () => {
    // 03:00 UTC on Dec 11 is still Dec 10 in New York.
    await order("2026-12-11T03:00:00Z", [{ sku: "A", qty: 1, price: 3499 }], { cogs: 800, ship: 400, fee: 131 });
    await rollupDailyPnl(t.db(), "2026-12-10");
    await rollupDailyPnl(t.db(), "2026-12-11");
    const { rows } = await t.db().query<any>("select pnl_date::text d, revenue_cents::int rev from daily_pnl where product_id is null order by d");
    expect(rows).toEqual([{ d: "2026-12-10", rev: 3499 }, { d: "2026-12-11", rev: 0 }]);
  });

  it("books refunds and lost disputes on the day they happen, and is safe to rerun", async () => {
    const id = await order("2026-12-09T15:00:00Z", [{ sku: "A", qty: 1, price: 3499 }], { cogs: 800, ship: 400, fee: 131 });
    await t.db().query("insert into refunds (order_id, amount_cents, reason, created_at) values ($1, 3499, 'late', '2026-12-10T15:00:00Z')", [id]);
    await t.db().query("insert into disputes (order_id, stripe_dispute_id, amount_cents, fee_cents, status, created_at) values ($1, 'dp_1', 3499, 1500, 'needs_response', '2026-12-10T16:00:00Z')", [id]);
    await rollupDailyPnl(t.db(), "2026-12-10");
    await rollupDailyPnl(t.db(), "2026-12-10");
    const { rows } = await t.db().query<any>(
      "select refunds_cents::int ref, chargebacks_cents::int cb, revenue_cents::int rev, net_profit_cents::int net from daily_pnl where product_id is null and pnl_date = '2026-12-10'");
    expect(rows).toEqual([{ ref: 3499, cb: 4999, rev: 0, net: -8498 }]);
  });
});

describe("Stripe ingestion", () => {
  const stripe: StripeApi = {
    balance: async () => ({ availableCents: 12_345, pendingCents: 6_000 }),
    paymentFeeCents: async (pi) => (pi.includes("pending") ? null : 131),
  };

  it("replaces zero fees with Stripe's actual fee, and skips unsettled payments", async () => {
    const db = t.db();
    await db.query("delete from refunds; delete from disputes; delete from order_items; delete from orders");
    await db.query(`insert into orders (customer_email, ship_country, paid_at, stripe_payment_intent_id) values
      ('a@x.com', 'US', now(), 'pi_settled'), ('b@x.com', 'US', now(), 'pi_pending')`);
    const r = await ingestFees(db, stripe);
    expect(r).toMatchObject({ checked: 2, updated: 1, pending: 1 });
    const { rows } = await db.query<any>("select stripe_payment_intent_id pi, processing_fee_cents::int fee from orders order by pi desc");
    expect(rows).toEqual([{ pi: "pi_settled", fee: 131 }, { pi: "pi_pending", fee: 0 }]);
  });

  it("snapshots cash and carries the supplier wallet forward net of payments", async () => {
    const db = t.db();
    await db.query("delete from cash_snapshots");
    await takeCashSnapshot(db, stripe, 5_000);
    await db.query(
      "insert into spend_ledger (kind, amount_cents, ref_type, ref_id, idempotency_key) values ('supplier_payment', 1200, 'order', 'o1', $1)",
      [`k-${Math.random()}`],
    );
    const r = await takeCashSnapshot(db, stripe);
    expect(r).toMatchObject({ stripeAvailable: 12_345, wallet: 3_800 });
  });
});

describe("circuit breakers", () => {
  beforeEach(async () => {
    await setSwitches(t.db(), { trading: true, fulfillment: true, ads: true });
    await t.db().query("delete from alerts; delete from refunds; delete from disputes; delete from order_items; delete from orders");
  });

  it("trips trading, fulfillment and ads on a daily loss past the limit, once", async () => {
    const db = t.db();
    await db.query("delete from daily_pnl; delete from ad_metrics; delete from ad_campaigns; delete from price_history; delete from product_variants; delete from products");
    await seedCatalog(db, [{ sku: "A", vid: "V1", costCents: 800, shipCents: 400, priceCents: 3499 }]);
    // A fully refunded order today: the costs are lost.
    const o = await db.query<{ id: string }>(`insert into orders (customer_email, ship_country, subtotal_cents, total_cents, cogs_cents, shipping_cost_cents, processing_fee_cents, refunded_cents, paid_at)
      values ('x@x.com', 'US', 3499, 3499, 800, 400, 131, 3499, now()) returning id`);
    await db.query("insert into order_items (order_id, variant_id, qty, unit_price_cents, unit_landed_cents_snapshot) select $1, id, 1, 3499, 1200 from product_variants", [o.rows[0]!.id]);
    let g = await loadGuardrails(db);
    expect(await checkDailyLoss(db, g)).toBe(-1331); // $13.31 loss: under the $25 limit
    expect((await loadSystemState(db)).tradingEnabled).toBe(true);
    await db.query("update guardrails set max_daily_loss_cents = 1000");
    g = await loadGuardrails(db);
    const net = await checkDailyLoss(db, g);
    expect(net).toBe(3499 - 800 - 400 - 131 - 3499);
    let s = await loadSystemState(db);
    expect(s).toMatchObject({ tradingEnabled: false, fulfillmentEnabled: false, adsEnabled: false });
    await checkDailyLoss(db, g);
    const { rows } = await db.query<any>("select count(*)::int c from alerts where kind = 'circuit_breaker'");
    expect(rows[0].c).toBe(1);
    await resetSwitches(db, ["trading", "fulfillment"], "jake");
    s = await loadSystemState(db);
    expect(s).toMatchObject({ tradingEnabled: true, fulfillmentEnabled: true, adsEnabled: false, trippedReason: null });
  });

  it("does not trip on one early dispute, but does at 3", async () => {
    const db = t.db();
    const g = await loadGuardrails(db);
    for (let i = 0; i < 5; i++) {
      await db.query("insert into orders (customer_email, ship_country, paid_at) values ('x@x.com', 'US', now())");
    }
    await db.query("insert into disputes (stripe_dispute_id, amount_cents, status) values ('d1', 100, 'needs_response')");
    await checkDisputeRate(db, g);
    expect((await loadSystemState(db)).tradingEnabled).toBe(true);
    await db.query("insert into disputes (stripe_dispute_id, amount_cents, status) values ('d2', 100, 'x'), ('d3', 100, 'x')");
    await checkDisputeRate(db, g);
    expect((await loadSystemState(db)).tradingEnabled).toBe(false);
  });

  it("switches fulfillment off when a supplier with live products goes stale", async () => {
    const db = t.db();
    await db.query("update suppliers set last_sync_at = now() - interval '3 hours'");
    const stale = await checkStaleSuppliers(db, await loadGuardrails(db));
    expect(stale).toEqual(["CJ"]);
    expect((await loadSystemState(db)).fulfillmentEnabled).toBe(false);
  });
});
