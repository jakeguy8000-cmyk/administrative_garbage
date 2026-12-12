import { int, type Db } from "@ds/core";

export interface Dashboard {
  generatedAt: string;
  switches: { trading: boolean; fulfillment: boolean; ads: boolean; trippedReason: string | null; adsUnlockedAt: string | null };
  pnl: { label: string; revenueCents: number; netCents: number; orders: number; adSpendCents: number; refundsCents: number }[];
  cash: { takenAt: string | null; supplierWalletCents: number; paidSinceCents: number; stripeAvailableCents: number; stripePendingCents: number };
  orders: Record<string, number>;
  oldestAwaitingFundsHours: number | null;
  approvals: { id: string; action: string; reason: string; expiresAt: string }[];
  alerts: { severity: string; kind: string; message: string; at: string }[];
  products: Record<string, number>;
  failedJobs: { job: string; at: string; error: string }[];
  adDecisions: { decision: string; shadow: boolean; reason: string; at: string }[];
}

/** Everything Jake checks, in one read-only query set. Used by /admin, /status and the daily digest. */
export async function loadDashboard(db: Db): Promise<Dashboard> {
  const s = (await db.query<any>("select * from system_state")).rows[0];
  const pnl = await db.query<{ label: string; revenue: string; net: string; orders: string; ads: string; refunds: string }>(
    `with g as (select (now() at time zone store_timezone)::date today from guardrails)
     select l.label, coalesce(sum(d.revenue_cents), 0) revenue, coalesce(sum(d.net_profit_cents), 0) net,
            coalesce(sum(d.orders_count), 0) orders, coalesce(sum(d.ad_spend_cents), 0) ads,
            coalesce(sum(d.refunds_cents + d.chargebacks_cents), 0) refunds
       from g cross join (values ('Today', 1, 0), ('Last 7 days', 7, 1), ('Last 30 days', 30, 2)) l(label, days, ord)
       left join daily_pnl d on d.product_id is null and d.pnl_date > g.today - l.days
      group by l.label, l.ord order by l.ord`,
  );
  const cash = (await db.query<any>(
    `select c.taken_at, c.supplier_wallet_cents, c.stripe_available_cents, c.stripe_pending_cents,
            (select coalesce(sum(amount_cents), 0) from spend_ledger where kind = 'supplier_payment' and created_at > c.taken_at) paid_since
       from cash_snapshots c order by taken_at desc limit 1`,
  )).rows[0];
  const orders = await db.query<{ status: string; n: string }>(
    "select status::text, count(*) n from orders where status not in ('pending_payment', 'cancelled') group by status",
  );
  const oldest = await db.query<{ h: string | null }>("select extract(epoch from now() - min(paid_at)) / 3600 h from orders where status = 'awaiting_funds'");
  const approvals = await db.query<{ id: string; action: string; reason: string; expires_at: Date }>(
    "select id, action::text, reason, expires_at from approvals where status = 'pending' and expires_at > now() order by requested_at",
  );
  const alerts = await db.query<{ severity: string; kind: string; message: string; created_at: Date }>(
    `select severity, kind, message, created_at from alerts where acked_at is null and created_at > now() - interval '7 days'
      order by case severity when 'critical' then 0 when 'warning' then 1 else 2 end, created_at desc limit 30`,
  );
  const products = await db.query<{ status: string; n: string }>("select status::text, count(*) n from products group by status");
  const jobs = await db.query<{ job: string; started_at: Date; detail: any }>(
    `select distinct on (job) job, started_at, detail from job_runs where ok = false and started_at > now() - interval '24 hours'
      order by job, started_at desc`,
  );
  const ads = await db.query<{ decision: string; shadow: boolean; reason: string; created_at: Date }>(
    "select decision, shadow, reason, created_at from ad_decisions order by created_at desc limit 10",
  );
  const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);
  return {
    generatedAt: new Date().toISOString(),
    switches: { trading: !!s?.trading_enabled, fulfillment: !!s?.fulfillment_enabled, ads: !!s?.ads_enabled, trippedReason: s?.tripped_reason ?? null, adsUnlockedAt: iso(s?.ads_unlocked_at) },
    pnl: pnl.rows.map((r) => ({ label: r.label, revenueCents: int(r.revenue), netCents: int(r.net), orders: int(r.orders), adSpendCents: int(r.ads), refundsCents: int(r.refunds) })),
    cash: {
      takenAt: iso(cash?.taken_at),
      supplierWalletCents: int(cash?.supplier_wallet_cents ?? 0),
      paidSinceCents: int(cash?.paid_since ?? 0),
      stripeAvailableCents: int(cash?.stripe_available_cents ?? 0),
      stripePendingCents: int(cash?.stripe_pending_cents ?? 0),
    },
    orders: Object.fromEntries(orders.rows.map((r) => [r.status, int(r.n)])),
    oldestAwaitingFundsHours: oldest.rows[0]?.h == null ? null : Math.round(Number(oldest.rows[0].h)),
    approvals: approvals.rows.map((a) => ({ id: a.id, action: a.action, reason: a.reason, expiresAt: iso(a.expires_at)! })),
    alerts: alerts.rows.map((a) => ({ severity: a.severity, kind: a.kind, message: a.message, at: iso(a.created_at)! })),
    products: Object.fromEntries(products.rows.map((r) => [r.status, int(r.n)])),
    failedJobs: jobs.rows.map((j) => ({ job: j.job, at: iso(j.started_at)!, error: String(j.detail?.error ?? "") })),
    adDecisions: ads.rows.map((a) => ({ decision: a.decision, shadow: a.shadow, reason: a.reason, at: iso(a.created_at)! })),
  };
}

const usd = (c: number) => `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toFixed(2)}`;

/** Plain-text summary for Telegram (/status and the daily digest). */
export async function dashboardSummary(db: Db): Promise<string> {
  const d = await loadDashboard(db);
  const on = (b: boolean) => (b ? "on" : "OFF");
  const lines = [
    `Trading ${on(d.switches.trading)} · Fulfillment ${on(d.switches.fulfillment)} · Ads ${on(d.switches.ads)}${d.switches.trippedReason ? `\nBreaker: ${d.switches.trippedReason}` : ""}`,
    ...d.pnl.map((p) => `${p.label}: ${p.orders} orders, revenue ${usd(p.revenueCents)}, net ${usd(p.netCents)}`),
    `CJ wallet ${usd(d.cash.supplierWalletCents - d.cash.paidSinceCents)} usable · Stripe ${usd(d.cash.stripeAvailableCents)} available, ${usd(d.cash.stripePendingCents)} pending`,
    `Waiting for funds: ${d.orders.awaiting_funds ?? 0}${d.oldestAwaitingFundsHours !== null ? ` (oldest ${d.oldestAwaitingFundsHours}h)` : ""} · Held: ${d.orders.held ?? 0}`,
    `Approvals waiting: ${d.approvals.length} · Open alerts: ${d.alerts.filter((a) => a.severity !== "info").length}`,
  ];
  if (d.failedJobs.length) lines.push(`Failing jobs: ${d.failedJobs.map((j) => j.job).join(", ")}`);
  return lines.join("\n");
}

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The read-only /admin page. Changes happen through Telegram approvals, never from this page. */
export function dashboardHtml(d: Dashboard): string {
  const pill = (label: string, ok: boolean) => `<span class="pill ${ok ? "on" : "off"}">${esc(label)} ${ok ? "on" : "off"}</span>`;
  const table = (head: string[], rows: string[][]) =>
    rows.length ? `<table><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</table>` : `<p class="muted">None.</p>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><meta http-equiv="refresh" content="300"><title>Store control</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:16px;max-width:1000px;margin:auto;color:#1a1a1a}h1{font-size:1.3rem}h2{font-size:1.05rem;margin-top:28px}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #eee;padding:6px;text-align:left;vertical-align:top}.pill{display:inline-block;padding:3px 10px;border-radius:99px;margin-right:6px;font-weight:600}
.on{background:#e3f6ea;color:#0a6b35}.off{background:#fde8e8;color:#9b1c1c}.critical{color:#9b1c1c;font-weight:600}.warning{color:#8a5300}.muted{color:#666}.neg{color:#9b1c1c}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}.card{border:1px solid #eee;border-radius:10px;padding:12px}.big{font-size:1.4rem;font-weight:700}</style></head><body>
<h1>Store control</h1><p class="muted">Updated ${esc(d.generatedAt.slice(0, 16).replace("T", " "))} UTC. Read only: approve and reject in Telegram.</p>
<p>${pill("Trading", d.switches.trading)}${pill("Fulfillment", d.switches.fulfillment)}${pill("Ads", d.switches.ads)}</p>
${d.switches.trippedReason ? `<p class="critical">Breaker tripped: ${esc(d.switches.trippedReason)}</p>` : ""}
<h2>Net profit</h2><div class="grid">${d.pnl.map((p) => `<div class="card"><div class="muted">${esc(p.label)}</div><div class="big ${p.netCents < 0 ? "neg" : ""}">${esc(usd(p.netCents))}</div><div class="muted">${p.orders} orders · revenue ${esc(usd(p.revenueCents))} · refunds ${esc(usd(p.refundsCents))} · ads ${esc(usd(p.adSpendCents))}</div></div>`).join("")}</div>
<h2>Cash</h2><div class="grid">
<div class="card"><div class="muted">CJ wallet usable now</div><div class="big">${esc(usd(d.cash.supplierWalletCents - d.cash.paidSinceCents))}</div><div class="muted">snapshot ${esc(d.cash.takenAt?.slice(0, 16).replace("T", " ") ?? "never")}</div></div>
<div class="card"><div class="muted">Stripe available</div><div class="big">${esc(usd(d.cash.stripeAvailableCents))}</div><div class="muted">${esc(usd(d.cash.stripePendingCents))} pending</div></div>
<div class="card"><div class="muted">Waiting for funds</div><div class="big">${d.orders.awaiting_funds ?? 0}</div><div class="muted">${d.oldestAwaitingFundsHours !== null ? `oldest ${d.oldestAwaitingFundsHours} hours` : "queue empty"} · held ${d.orders.held ?? 0}</div></div></div>
<h2>Approvals waiting</h2>${table(["Action", "Request", "Expires"], d.approvals.map((a) => [esc(a.action), esc(a.reason), esc(a.expiresAt.slice(0, 16).replace("T", " "))]))}
<h2>Alerts (7 days, not acknowledged)</h2>${table(["", "Kind", "Message", "When"], d.alerts.map((a) => [`<span class="${esc(a.severity)}">${esc(a.severity)}</span>`, esc(a.kind), esc(a.message), esc(a.at.slice(0, 16).replace("T", " "))]))}
<h2>Orders</h2>${table(["Status", "Count"], Object.entries(d.orders).map(([k, v]) => [esc(k), String(v)]))}
<h2>Catalog</h2>${table(["Status", "Products"], Object.entries(d.products).map(([k, v]) => [esc(k), String(v)]))}
<h2>Ad decisions</h2>${table(["Decision", "Mode", "Reason", "When"], d.adDecisions.map((a) => [esc(a.decision), a.shadow ? "shadow" : "live", esc(a.reason), esc(a.at.slice(0, 16).replace("T", " "))]))}
<h2>Failing jobs (24h)</h2>${table(["Job", "Last failure", "Error"], d.failedJobs.map((j) => [esc(j.job), esc(j.at.slice(0, 16).replace("T", " ")), esc(j.error)]))}
</body></html>`;
}
