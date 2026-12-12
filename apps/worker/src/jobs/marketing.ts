import { unitEconomics } from "@ds/pricing";
import {
  guard,
  int,
  loadGuardrails,
  loadSystemState,
  raiseAlert,
  requestApproval,
  runJob,
  silentNotifier,
  type Db,
  type Guardrails,
  type Notifier,
} from "@ds/core";

/** What the kill and scale rules need from an ad platform. No platform is connected at launch. */
export interface AdsApi {
  pause(c: AdTarget): Promise<void>;
  setDailyBudget(c: AdTarget, cents: number, idempotencyKey: string): Promise<void>;
}

export interface AdTarget {
  platform: string;
  externalCampaignId: string;
  externalAdsetId: string | null;
}

const PAID = "('paid', 'awaiting_funds', 'held', 'placing', 'placed', 'shipped', 'delivered', 'refunded', 'partially_refunded')";

/** Trailing 30-day realized net profit, from the store rows of daily_pnl. */
export async function trailingNetProfit(db: Db, days = 30): Promise<number> {
  const { rows } = await db.query<{ net: string }>(
    `select coalesce(sum(net_profit_cents), 0) net from daily_pnl, guardrails g
      where product_id is null and pnl_date > (now() at time zone g.store_timezone)::date - $1::int`,
    [days],
  );
  return int(rows[0]!.net);
}

/**
 * Organic kill (CLAUDE.md section 10): a product with no sales `organic_kill_days` after it was
 * published is paused. The reason is recorded so the stock sync never resumes it by itself.
 */
export async function organicKill(db: Db, g: Guardrails, notifier: Notifier = silentNotifier): Promise<number> {
  const { rows } = await db.query<{ id: string; title: string }>(
    `update products p set status = 'paused', auto_paused_reason = 'no_sales', updated_at = now()
      where p.status = 'published' and p.published_at < now() - make_interval(days => $1)
        and not exists (select 1 from order_items oi join orders o on o.id = oi.order_id
                         join product_variants v on v.id = oi.variant_id
                        where v.product_id = p.id and o.status in ${PAID})
      returning p.id, p.title`,
    [g.organicKillDays],
  );
  for (const p of rows) {
    await raiseAlert(db, { severity: "warning", kind: "product_paused_no_sales", message: `${p.title}: no sales in ${g.organicKillDays} days, paused`, productId: p.id }, notifier);
  }
  return rows.length;
}

/** Refund kill: delist a product whose 30-day refund rate is over the limit, once it has enough orders. */
export async function refundKill(db: Db, g: Guardrails, notifier: Notifier = silentNotifier): Promise<number> {
  const { rows } = await db.query<{ id: string; title: string; orders: string; refunded: string }>(
    `with o as (
       select distinct v.product_id, o.id, o.refunded_cents > 0 refunded
         from orders o join order_items oi on oi.order_id = o.id join product_variants v on v.id = oi.variant_id
        where o.paid_at >= now() - interval '30 days' and o.status in ${PAID})
     select p.id, p.title, count(*) orders, count(*) filter (where o.refunded) refunded
       from o join products p on p.id = o.product_id
      where p.status in ('published', 'paused')
      group by p.id, p.title
     having count(*) >= $1 and count(*) filter (where o.refunded)::numeric / count(*) > $2`,
    [g.refundKillMinOrders, g.refundRateKill],
  );
  for (const p of rows) {
    const rate = ((int(p.refunded) / int(p.orders)) * 100).toFixed(1);
    await db.tx(async (t) => {
      await t.query("update products set status = 'delisted', delisted_at = now(), delist_reason = $2, updated_at = now() where id = $1", [p.id, `refund rate ${rate}% over 30 days`]);
      await t.query("update product_variants set is_purchasable = false where product_id = $1", [p.id]);
    });
    await raiseAlert(db, { severity: "warning", kind: "product_delisted_refunds", message: `${p.title} delisted: ${p.refunded} of ${p.orders} orders refunded (${rate}%)`, productId: p.id }, notifier);
  }
  return rows.length;
}

/**
 * Ads stay locked until trailing 30-day net profit reaches `ads_unlock_min_profit_cents`; then Jake
 * is asked once. The proposed monthly cap is `ad_budget_share_of_profit` of that profit.
 */
export async function checkAdsUnlock(db: Db, g: Guardrails, notifier: Notifier = silentNotifier): Promise<string | null> {
  const state = await loadSystemState(db);
  if (state.adsUnlockedAt) return null;
  const profit = await trailingNetProfit(db);
  if (profit < g.adsUnlockMinProfitCents) return null;
  const pending = await db.query(
    "select 1 from approvals where action = 'raise_cap' and payload->>'kind' = 'unlock_ads' and status in ('pending', 'approved')",
  );
  if (pending.rowCount) return null;
  const monthly = Math.floor(profit * g.adBudgetShareOfProfit);
  const daily = Math.floor(monthly / 30);
  const id = await requestApproval(
    db,
    "raise_cap",
    { kind: "unlock_ads", monthlyCapCents: monthly, dailyCapCents: daily, trailingProfitCents: profit },
    `30-day net profit is $${(profit / 100).toFixed(2)}. Unlock paid ads with a $${(monthly / 100).toFixed(2)} monthly cap ($${(daily / 100).toFixed(2)} a day)? Kill and scale run in shadow mode for ${g.adsShadowDays} days first.`,
    monthly,
  );
  await raiseAlert(db, { severity: "warning", kind: "ads_unlock_ready", message: `Ads can unlock: approval ${id.slice(0, 8)} is waiting for you` }, notifier);
  return id;
}

interface CampaignRow {
  id: string;
  platform: string;
  external_campaign_id: string;
  external_adset_id: string | null;
  product_id: string | null;
  daily_budget_cents: string;
}

interface Metrics {
  spendCents: number;
  orders: number;
  spendWindowCents: number;
  ordersWindow: number;
  breakevenCpaCents: number;
  maxCpaCents: number;
}

/** Our own Stripe-attributed orders: utm_campaign must carry the platform campaign id. */
async function campaignMetrics(db: Db, c: CampaignRow, g: Guardrails): Promise<Metrics | null> {
  if (!c.product_id) return null;
  const econ = await db.query<{ price_cents: string; landed_cost_cents: string }>(
    "select price_cents, landed_cost_cents from product_variants where product_id = $1",
    [c.product_id],
  );
  if (!econ.rows.length) return null;
  // The least profitable variant sets the allowance, so a mix of variants never loses money.
  const ue = econ.rows.map((v) => unitEconomics(int(v.price_cents), int(v.landed_cost_cents), g));
  const breakevenCpaCents = Math.min(...ue.map((u) => u.breakevenCpaCents));
  const maxCpaCents = Math.min(...ue.map((u) => u.maxCpaCents));
  const { rows } = await db.query<{ spend: string; spend_w: string; orders: string; orders_w: string }>(
    `select
       (select coalesce(sum(spend_cents), 0) from ad_metrics where ad_campaign_id = $1) spend,
       (select coalesce(sum(spend_cents), 0) from ad_metrics where ad_campaign_id = $1 and bucket_start >= now() - make_interval(hours => $3)) spend_w,
       (select count(*) from orders where utm->>'utm_campaign' = $2 and status in ${PAID}) orders,
       (select count(*) from orders where utm->>'utm_campaign' = $2 and status in ${PAID} and paid_at >= now() - make_interval(hours => $3)) orders_w`,
    [c.id, c.external_campaign_id, g.scaleWindowHours],
  );
  const r = rows[0]!;
  return { spendCents: int(r.spend), orders: int(r.orders), spendWindowCents: int(r.spend_w), ordersWindow: int(r.orders_w), breakevenCpaCents, maxCpaCents };
}

/**
 * Kill and scale (CLAUDE.md section 10), measured on our own orders, never the platform's claims.
 * In shadow mode (the first `ads_shadow_days` after unlock) decisions are only logged.
 */
export async function evaluateAds(db: Db, ads: AdsApi | null, notifier: Notifier = silentNotifier): Promise<Record<string, number>> {
  return runJob(db, "evaluate_ads", async () => {
    const g = await loadGuardrails(db);
    const state = await loadSystemState(db);
    const out = { kill: 0, scale: 0, approvals: 0, denied: 0 };
    if (!state.adsUnlockedAt) return out;
    const shadow = Date.now() < state.adsUnlockedAt.getTime() + g.adsShadowDays * 86_400_000;
    const { rows } = await db.query<CampaignRow>(
      `select id, platform::text, external_campaign_id, external_adset_id, product_id, daily_budget_cents
         from ad_campaigns where status = 'active' and managed_by_system`,
    );
    for (const c of rows) {
      const m = await campaignMetrics(db, c, g);
      if (!m) continue;
      const target: AdTarget = { platform: c.platform, externalCampaignId: c.external_campaign_id, externalAdsetId: c.external_adset_id };
      const cpa = m.orders > 0 ? m.spendCents / m.orders : Infinity;

      // Kill: spent the kill multiple of break-even CPA and still acquiring above break-even.
      if (m.breakevenCpaCents <= 0 || (m.spendCents >= g.killSpendMultiple * m.breakevenCpaCents && cpa > m.breakevenCpaCents)) {
        const reason = `spent $${(m.spendCents / 100).toFixed(2)} for ${m.orders} orders; break-even CPA is $${(m.breakevenCpaCents / 100).toFixed(2)}`;
        const d = await logDecision(db, c.id, "kill", shadow, reason, m, null);
        out.kill++;
        if (shadow) continue;
        if (!ads) {
          await raiseAlert(db, { severity: "critical", kind: "ad_kill_manual", message: `Pause campaign ${c.external_campaign_id} by hand: ${reason} (no ad platform connected)` }, notifier);
          continue;
        }
        await ads.pause(target);
        await db.query("update ad_campaigns set status = 'killed', killed_reason = $2, daily_budget_cents = 0 where id = $1", [c.id, reason]);
        await db.query("update ad_decisions set executed_at = now() where id = $1", [d]);
        await raiseAlert(db, { severity: "warning", kind: "ad_killed", message: `Killed ${c.external_campaign_id}: ${reason}` }, notifier);
        continue;
      }

      // Scale: CPA at or under max CPA over the window, with enough purchases, at most once a day.
      if (m.ordersWindow >= g.scaleMinPurchases && m.spendWindowCents / m.ordersWindow <= m.maxCpaCents) {
        const recent = await db.query("select 1 from ad_decisions where ad_campaign_id = $1 and decision = 'scale' and created_at > now() - interval '24 hours'", [c.id]);
        if (recent.rowCount) continue;
        const current = int(c.daily_budget_cents);
        const next = Math.ceil(current * (1 + g.scaleStepPct));
        const reason = `${m.ordersWindow} orders in ${g.scaleWindowHours}h at $${(m.spendWindowCents / m.ordersWindow / 100).toFixed(2)} CPA (max $${(m.maxCpaCents / 100).toFixed(2)})`;
        const d = await logDecision(db, c.id, "scale", shadow, reason, m, next);
        out.scale++;
        if (shadow || !ads) continue;
        const r = await scaleCampaign(db, ads, c.id, target, next, `ad-scale-${c.id}-${d}`, undefined, notifier);
        if (r === "needs_approval") {
          const ap = await requestApproval(db, "scale_ad_budget", { adCampaignId: c.id, fromCents: current, toCents: next, decisionId: d }, `Scale ${c.external_campaign_id} from $${(current / 100).toFixed(2)} to $${(next / 100).toFixed(2)} a day: ${reason}`, next);
          await db.query("update ad_decisions set approval_id = $2 where id = $1", [d, ap]);
          out.approvals++;
        } else if (r !== "executed") {
          out.denied++;
        } else {
          await db.query("update ad_decisions set executed_at = now() where id = $1", [d]);
        }
      }
    }
    return out;
  });
}

async function logDecision(db: Db, campaignId: string, decision: "kill" | "scale", shadow: boolean, reason: string, m: Metrics, newBudget: number | null): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "insert into ad_decisions (ad_campaign_id, decision, shadow, reason, metrics, new_budget_cents) values ($1, $2, $3, $4, $5, $6) returning id",
    [campaignId, decision, shadow, reason, JSON.stringify({ ...m, cpaCents: m.orders ? Math.round(m.spendCents / m.orders) : null }), newBudget],
  );
  return rows[0]!.id;
}

/** Changes a daily budget through guard(): kill switch, daily and monthly caps, approval line. */
export async function scaleCampaign(
  db: Db,
  ads: AdsApi,
  campaignId: string,
  target: AdTarget,
  cents: number,
  idempotencyKey: string,
  approvalId: string | undefined,
  notifier: Notifier = silentNotifier,
): Promise<"executed" | "needs_approval" | "denied" | "duplicate"> {
  const r = await guard(
    db,
    { kind: "ad_budget_change", amountCents: cents, adCampaignId: campaignId, idempotencyKey, approvalId },
    async () => {
      await ads.setDailyBudget(target, cents, idempotencyKey);
      await db.query("update ad_campaigns set daily_budget_cents = $2 where id = $1", [campaignId, cents]);
    },
    { notifier },
  );
  if (r.status === "denied") return r.reason === "needs_approval" ? "needs_approval" : "denied";
  return r.status;
}

/** Daily marketing loop: organic and refund kills, the ads unlock check. */
export async function runMarketingDaily(db: Db, notifier: Notifier = silentNotifier) {
  return runJob(db, "marketing_daily", async () => {
    const g = await loadGuardrails(db);
    return {
      pausedNoSales: await organicKill(db, g, notifier),
      delistedRefunds: await refundKill(db, g, notifier),
      unlockApproval: (await checkAdsUnlock(db, g, notifier)) ?? "",
    };
  });
}
