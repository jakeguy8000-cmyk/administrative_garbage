import { int, type Db } from "./db.js";
import { raiseAlert, silentNotifier, type Notifier } from "./alerts.js";
import type { Guardrails } from "./guardrails.js";

export type Switch = "trading" | "fulfillment" | "ads" | "repricing";

const column: Record<Switch, string> = {
  trading: "trading_enabled",
  fulfillment: "fulfillment_enabled",
  ads: "ads_enabled",
  repricing: "repricing_enabled",
};

/** Turns switches off and alerts Jake. Only Jake turns them back on (resetSwitches). */
export async function tripBreaker(
  db: Db,
  switches: Switch[],
  reason: string,
  notifier: Notifier = silentNotifier,
): Promise<boolean> {
  const sets = switches.map((s) => `${column[s]} = false`).join(", ");
  const anyOn = switches.map((s) => column[s]).join(" or ");
  const r = await db.query(
    `update system_state set ${sets}, tripped_reason = $1, tripped_at = now(), updated_at = now()
      where id and (${anyOn})`,
    [reason],
  );
  if (!r.rowCount) return false; // already off: no repeat alert
  await raiseAlert(
    db,
    { severity: "critical", kind: "circuit_breaker", message: `${switches.join(", ")} switched off: ${reason}` },
    notifier,
  );
  return true;
}

/** For Jake's manual reset only. No automated job may call this. */
export async function resetSwitches(db: Db, switches: Switch[], by: string): Promise<void> {
  const sets = switches.map((s) => `${column[s]} = true`).join(", ");
  await db.query(`update system_state set ${sets}, tripped_reason = null, tripped_at = null, updated_at = now() where id`);
  await raiseAlert(db, { severity: "info", kind: "switch_reset", message: `${switches.join(", ")} switched on by ${by}` });
}

/** Today's realized net per CLAUDE.md section 11: trips everything past max_daily_loss. */
export async function checkDailyLoss(db: Db, g: Guardrails, notifier?: Notifier): Promise<number> {
  const { rows } = await db.query<{ net: string }>(
    `select coalesce(sum(revenue_cents - cogs_cents - shipping_cost_cents - processing_fee_cents
                         - refunds_cents - ad_spend_cents), 0) net
       from v_pnl_today`,
  );
  const net = int(rows[0]!.net);
  if (net < -g.maxDailyLossCents) {
    await tripBreaker(db, ["trading", "fulfillment", "ads"], `today's net is -$${(-net / 100).toFixed(2)}`, notifier);
  }
  return net;
}

/** 30-day dispute rate. Needs 20 orders or 3 disputes before it can trip, so one early dispute does not. */
export async function checkDisputeRate(db: Db, g: Guardrails, notifier?: Notifier): Promise<number | null> {
  const { rows } = await db.query<{ orders: string; disputes: string }>(
    `select (select count(*) from orders where paid_at >= now() - interval '30 days') orders,
            (select count(*) from disputes where created_at >= now() - interval '30 days') disputes`,
  );
  const orders = int(rows[0]!.orders);
  const disputes = int(rows[0]!.disputes);
  if (orders === 0) return null;
  const rate = disputes / orders;
  if ((orders >= g.refundKillMinOrders || disputes >= 3) && rate > g.disputeRateTrip) {
    await tripBreaker(db, ["trading"], `dispute rate ${(rate * 100).toFixed(2)}% over 30 days`, notifier);
  }
  return rate;
}

/** Supplier data older than stale_data_minutes switches fulfillment off. */
export async function checkStaleSuppliers(db: Db, g: Guardrails, notifier?: Notifier): Promise<string[]> {
  const { rows } = await db.query<{ name: string }>(
    `select s.name from suppliers s
      where s.status = 'active'
        and exists (select 1 from products p where p.supplier_id = s.id and p.status = 'published')
        and (s.last_sync_at is null or s.last_sync_at < now() - make_interval(mins => $1))`,
    [g.staleDataMinutes],
  );
  const stale = rows.map((r) => r.name);
  if (stale.length) {
    await tripBreaker(db, ["fulfillment"], `supplier data is stale: ${stale.join(", ")}`, notifier);
  }
  return stale;
}
