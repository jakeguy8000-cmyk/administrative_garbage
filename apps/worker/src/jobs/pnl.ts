import { int, raiseAlert, runJob, silentNotifier, type Db, type Notifier } from "@ds/core";
import type { StripeApi } from "../stripe/client.js";

/**
 * The P&L calculator. Three pieces:
 *   1. ingestFees:      replaces estimated fees with what Stripe actually charged
 *   2. takeCashSnapshot: records what cash exists (the cash gate reads this)
 *   3. rollupDailyPnl:  rebuilds daily_pnl rows for a day, per product and for the store
 * Live intraday numbers come from v_pnl_today; daily_pnl is the durable record.
 */

export async function ingestFees(db: Db, stripe: StripeApi, notifier: Notifier = silentNotifier) {
  return runJob(db, "ingest_fees", async () => {
    const { rows } = await db.query<{ id: string; pi: string }>(
      `select id, stripe_payment_intent_id pi from orders
        where stripe_payment_intent_id is not null and processing_fee_cents = 0
          and paid_at is not null and paid_at >= now() - interval '30 days'
        order by paid_at limit 50`,
    );
    let updated = 0;
    let pending = 0;
    for (const o of rows) {
      try {
        const fee = await stripe.paymentFeeCents(o.pi);
        if (fee === null) {
          pending++;
          continue;
        }
        await db.query("update orders set processing_fee_cents = $2, updated_at = now() where id = $1", [o.id, fee]);
        updated++;
      } catch (err) {
        await raiseAlert(db, { severity: "warning", kind: "stripe_fee_error", message: String(err), orderId: o.id }, notifier);
      }
    }
    return { checked: rows.length, updated, pending };
  });
}

/**
 * Records Stripe's balance and the supplier wallet. CJ's wallet balance is entered by Jake
 * (or a later CJ wallet API call); until then the last known value carries forward,
 * which is safe because the guard subtracts every supplier payment made since.
 */
export async function takeCashSnapshot(db: Db, stripe: StripeApi, supplierWalletCents?: number) {
  return runJob(db, "cash_snapshot", async () => {
    const bal = await stripe.balance();
    let wallet = supplierWalletCents;
    if (wallet === undefined) {
      const { rows } = await db.query<{ w: string; spent: string }>(
        `select s.supplier_wallet_cents w,
                (select coalesce(sum(amount_cents), 0) from spend_ledger
                  where kind = 'supplier_payment' and created_at >= s.taken_at) spent
           from cash_snapshots s order by taken_at desc, id desc limit 1`,
      );
      wallet = rows[0] ? Math.max(0, int(rows[0].w) - int(rows[0].spent)) : 0;
    }
    const committed = await db.query<{ c: string }>(
      `select coalesce(sum(oi.unit_landed_cents_snapshot * oi.qty), 0) c
         from orders o join order_items oi on oi.order_id = o.id
        where o.status in ('paid', 'awaiting_funds', 'held')`,
    );
    await db.query(
      `insert into cash_snapshots (stripe_available_cents, stripe_pending_cents, supplier_wallet_cents, committed_unplaced_cents)
       values ($1, $2, $3, $4)`,
      [bal.availableCents, bal.pendingCents, wallet, int(committed.rows[0]!.c)],
    );
    return { stripeAvailable: bal.availableCents, stripePending: bal.pendingCents, wallet, committed: int(committed.rows[0]!.c) };
  });
}

/**
 * Rebuilds daily_pnl for one calendar day in the store's time zone.
 * - Sales, COGS, freight and fees count on the day the order was paid.
 * - Refunds and chargebacks count on the day they happened (cash truth).
 * - Order-level amounts are split across products by each line's share of the subtotal.
 * - The store row (product_id null) holds the totals plus overhead from the ledger.
 */
export async function rollupDailyPnl(db: Db, day: string): Promise<number> {
  return db.tx(async (t) => {
    await t.query("delete from daily_pnl where pnl_date = $1::date", [day]);
    const sql = `
      with tz as (select store_timezone z from guardrails),
      bounds as (
        select ($1::date::timestamp at time zone tz.z) lo, (($1::date + 1)::timestamp at time zone tz.z) hi from tz
      ),
      lines as (
        select o.id order_id, pv.product_id, oi.qty,
               case when o.subtotal_cents > 0 then (oi.unit_price_cents * oi.qty)::numeric / o.subtotal_cents
                    else 1.0 / count(*) over (partition by o.id) end share
          from orders o join order_items oi on oi.order_id = o.id join product_variants pv on pv.id = oi.variant_id
      ),
      sales as (
        select l.product_id,
               count(distinct o.id) orders_count, sum(l.qty) units,
               sum((o.total_cents - o.tax_cents) * l.share) revenue,
               sum(o.cogs_cents * l.share) cogs,
               sum(o.shipping_cost_cents * l.share) ship,
               sum(o.processing_fee_cents * l.share) fees
          from orders o join lines l on l.order_id = o.id, bounds b
         where o.paid_at >= b.lo and o.paid_at < b.hi
         group by l.product_id
      ),
      refs as (
        select l.product_id, sum(r.amount_cents * l.share) refunds
          from refunds r join lines l on l.order_id = r.order_id, bounds b
         where r.created_at >= b.lo and r.created_at < b.hi
         group by l.product_id
      ),
      cbs as (
        select l.product_id, sum((d.amount_cents + d.fee_cents) * l.share) chargebacks
          from disputes d join lines l on l.order_id = d.order_id, bounds b
         where d.created_at >= b.lo and d.created_at < b.hi and d.status <> 'won'
         group by l.product_id
      ),
      ads as (
        select m.product_id, sum(m.spend_cents) spend
          from ad_metrics m, bounds b
         where m.bucket_start >= b.lo and m.bucket_start < b.hi
         group by m.product_id
      ),
      ids as (
        select product_id from sales union select product_id from refs
        union select product_id from cbs union select product_id from ads
      )
      insert into daily_pnl (pnl_date, product_id, orders_count, units, revenue_cents, cogs_cents, shipping_cost_cents,
                             processing_fee_cents, refunds_cents, chargebacks_cents, ad_spend_cents)
      select $1::date, ids.product_id,
             coalesce(s.orders_count, 0), coalesce(s.units, 0),
             round(coalesce(s.revenue, 0)), round(coalesce(s.cogs, 0)), round(coalesce(s.ship, 0)),
             round(coalesce(s.fees, 0)), round(coalesce(r.refunds, 0)), round(coalesce(c.chargebacks, 0)),
             coalesce(a.spend, 0)
        from ids
        left join sales s on s.product_id is not distinct from ids.product_id
        left join refs r on r.product_id is not distinct from ids.product_id
        left join cbs c on c.product_id is not distinct from ids.product_id
        left join ads a on a.product_id is not distinct from ids.product_id
       where ids.product_id is not null`;
    const r = await t.query(sql, [day]);

    // Store row: totals from the per-product rows (so they always add up), plus
    // un-attributed ad spend and overhead, plus orders counted once (not per product).
    await t.query(
      `with tz as (select store_timezone z from guardrails),
       bounds as (select ($1::date::timestamp at time zone tz.z) lo, (($1::date + 1)::timestamp at time zone tz.z) hi from tz)
       insert into daily_pnl (pnl_date, product_id, orders_count, units, revenue_cents, cogs_cents, shipping_cost_cents,
                              processing_fee_cents, refunds_cents, chargebacks_cents, ad_spend_cents, overhead_cents)
       select $1::date, null,
              (select count(*) from orders o, bounds b where o.paid_at >= b.lo and o.paid_at < b.hi),
              coalesce(sum(p.units), 0), coalesce(sum(p.revenue_cents), 0), coalesce(sum(p.cogs_cents), 0),
              coalesce(sum(p.shipping_cost_cents), 0), coalesce(sum(p.processing_fee_cents), 0),
              coalesce(sum(p.refunds_cents), 0), coalesce(sum(p.chargebacks_cents), 0),
              coalesce(sum(p.ad_spend_cents), 0)
                + (select coalesce(sum(spend_cents), 0) from ad_metrics m, bounds b
                    where m.product_id is null and m.bucket_start >= b.lo and m.bucket_start < b.hi),
              (select coalesce(sum(amount_cents), 0) from spend_ledger l, bounds b
                where l.kind = 'subscription_fee' and l.created_at >= b.lo and l.created_at < b.hi)
         from daily_pnl p where p.pnl_date = $1::date and p.product_id is not null`,
      [day],
    );
    return (r.rowCount ?? 0) + 1;
  });
}

/** Today and yesterday in the store's time zone (yesterday catches late fees and refunds). */
export async function rollupRecent(db: Db) {
  return runJob(db, "pnl_rollup", async () => {
    const { rows } = await db.query<{ today: string; yesterday: string }>(
      `select (now() at time zone store_timezone)::date::text today,
              ((now() at time zone store_timezone)::date - 1)::text yesterday from guardrails`,
    );
    const { today, yesterday } = rows[0]!;
    const a = await rollupDailyPnl(db, yesterday);
    const b = await rollupDailyPnl(db, today);
    return { yesterday, today, rows: a + b };
  });
}
