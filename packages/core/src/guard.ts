import { int, intOrNull, type Db } from "./db.js";
import { loadGuardrails, loadSystemState, type Guardrails, type SystemState } from "./guardrails.js";
import { raiseAlert, silentNotifier, type Notifier } from "./alerts.js";

/**
 * Every money-moving action goes through guard() (CLAUDE.md rule 4). It runs in one
 * transaction that locks system_state, so money actions are serialized:
 *
 *   1. kill switch flags   2. caps   3. approvals   4. cash
 *   5. ledger row written  6. the outbound call runs  7. commit
 *
 * If the outbound call throws, the transaction rolls back and no ledger row remains.
 * Outbound calls must carry `idempotencyKey`, so a retry after a lost commit is safe.
 */
export type MoneyAction =
  | { kind: "supplier_payment"; amountCents: number; orderId: string; idempotencyKey: string }
  | { kind: "refund"; amountCents: number; orderId: string; idempotencyKey: string; approvalId?: string }
  | {
      kind: "ad_budget_change";
      /** The new daily budget for this campaign. */
      amountCents: number;
      adCampaignId: string;
      idempotencyKey: string;
      approvalId?: string;
    };

export type DenyReason =
  | "kill_switch"
  | "over_single_order_cap"
  | "over_daily_supplier_cap"
  | "insufficient_supplier_funds"
  | "no_cash_snapshot"
  | "stale_cash_snapshot"
  | "insufficient_stripe_balance"
  | "needs_approval"
  | "invalid_approval"
  | "over_daily_ad_cap"
  | "over_monthly_ad_cap"
  | "invalid_amount";

export type GuardResult<R> =
  | { status: "executed"; result: R; ledgerId: number }
  | { status: "duplicate"; ledgerId: number }
  | { status: "denied"; reason: DenyReason; detail: string };

export interface GuardOptions {
  notifier?: Notifier;
}

class Denied extends Error {
  constructor(
    readonly reason: DenyReason,
    readonly detail: string,
  ) {
    super(`${reason}: ${detail}`);
  }
}

const dayStart = `(date_trunc('day', now() at time zone (select store_timezone from guardrails)) at time zone (select store_timezone from guardrails))`;
const monthStart = `(date_trunc('month', now() at time zone (select store_timezone from guardrails)) at time zone (select store_timezone from guardrails))`;

const cents = (c: number) => `$${(c / 100).toFixed(2)}`;

export async function guard<R>(
  db: Db,
  action: MoneyAction,
  execute: () => Promise<R>,
  opts: GuardOptions = {},
): Promise<GuardResult<R>> {
  const notifier = opts.notifier ?? silentNotifier;
  if (!Number.isSafeInteger(action.amountCents) || action.amountCents < 0) {
    return { status: "denied", reason: "invalid_amount", detail: `amount ${action.amountCents}` };
  }

  try {
    return await db.tx(async (t) => {
      const state = await loadSystemState(t, true);
      const existing = await t.query<{ id: string }>(
        "select id from spend_ledger where idempotency_key = $1",
        [action.idempotencyKey],
      );
      if (existing.rows[0]) return { status: "duplicate", ledgerId: int(existing.rows[0].id) };

      const g = await loadGuardrails(t);
      let approvalId: string | null = null;
      let refType: string;
      let refId: string;
      let ledgerKind: string;

      switch (action.kind) {
        case "supplier_payment":
          await checkSupplierPayment(t, g, state, action.amountCents);
          ledgerKind = "supplier_payment";
          refType = "order";
          refId = action.orderId;
          break;
        case "refund":
          approvalId = await checkRefund(t, g, action);
          ledgerKind = "refund";
          refType = "order";
          refId = action.orderId;
          break;
        case "ad_budget_change":
          approvalId = await checkAdBudget(t, g, state, action);
          ledgerKind = "ad_budget_change";
          refType = "ad_campaign";
          refId = action.adCampaignId;
          break;
      }

      const ins = await t.query<{ id: string }>(
        `insert into spend_ledger (kind, amount_cents, ref_type, ref_id, approval_id, idempotency_key)
         values ($1, $2, $3, $4, $5, $6) returning id`,
        [ledgerKind, action.amountCents, refType, refId, approvalId, action.idempotencyKey],
      );
      const result = await execute();
      return { status: "executed", result, ledgerId: int(ins.rows[0]!.id) };
    });
  } catch (err) {
    if (err instanceof Denied) {
      await raiseAlert(
        db,
        {
          severity: "warning",
          kind: `guard_denied_${action.kind}`,
          message: `${action.kind} of ${cents(action.amountCents)} denied (${err.reason}): ${err.detail}`,
          orderId: "orderId" in action ? action.orderId : null,
        },
        notifier,
      );
      return { status: "denied", reason: err.reason, detail: err.detail };
    }
    throw err;
  }
}

async function checkSupplierPayment(t: Db, g: Guardrails, s: SystemState, amount: number): Promise<void> {
  if (!s.fulfillmentEnabled) throw new Denied("kill_switch", "fulfillment is switched off");
  if (amount > g.maxSingleOrderCogsCents) {
    throw new Denied("over_single_order_cap", `${cents(amount)} is over ${cents(g.maxSingleOrderCogsCents)}`);
  }
  const today = await sumLedger(t, "supplier_payment", dayStart);
  if (today + amount > g.dailySupplierPayoutCapCents) {
    throw new Denied(
      "over_daily_supplier_cap",
      `${cents(today)} already paid today, cap ${cents(g.dailySupplierPayoutCapCents)}`,
    );
  }
  // Cash gate (CLAUDE.md section 7). Spendable money is the supplier wallet, less
  // everything paid to the supplier since the snapshot. A stale snapshot is still
  // safe here: the wallet only grows when Jake tops it up.
  const snap = await latestSnapshot(t);
  if (!snap) throw new Denied("no_cash_snapshot", "no cash snapshot recorded yet");
  const spentSince = await sumLedgerSince(t, "supplier_payment", snap.takenAt);
  const spendable = snap.supplierWalletCents - spentSince - g.cashFloorCents;
  if (spendable < amount) {
    throw new Denied("insufficient_supplier_funds", `${cents(spendable)} spendable, ${cents(amount)} needed`);
  }
}

async function checkRefund(
  t: Db,
  g: Guardrails,
  a: Extract<MoneyAction, { kind: "refund" }>,
): Promise<string | null> {
  let approvalId: string | null = null;
  if (a.amountCents > g.refundAutoMaxCents) {
    if (!a.approvalId) {
      throw new Denied("needs_approval", `refund over ${cents(g.refundAutoMaxCents)} needs Jake's approval`);
    }
    await checkApproval(t, a.approvalId, "refund", a.amountCents, { orderId: a.orderId });
    approvalId = a.approvalId;
  }
  // Refunds come out of the Stripe balance. Never let one push it negative unattended.
  const snap = await latestSnapshot(t);
  if (!snap) throw new Denied("no_cash_snapshot", "no cash snapshot recorded yet");
  if (snap.ageMinutes > g.staleDataMinutes && !approvalId) {
    throw new Denied("stale_cash_snapshot", `cash snapshot is ${Math.round(snap.ageMinutes)} minutes old`);
  }
  const refundedSince = await sumLedgerSince(t, "refund", snap.takenAt);
  const available = snap.stripeAvailableCents - refundedSince;
  if (available < a.amountCents && !approvalId) {
    throw new Denied("insufficient_stripe_balance", `${cents(available)} available in Stripe`);
  }
  return approvalId;
}

async function checkAdBudget(
  t: Db,
  g: Guardrails,
  s: SystemState,
  a: Extract<MoneyAction, { kind: "ad_budget_change" }>,
): Promise<string | null> {
  if (!s.adsEnabled) throw new Denied("kill_switch", "ads are switched off");
  const others = await t.query<{ total: string | null }>(
    `select coalesce(sum(daily_budget_cents), 0) total from ad_campaigns
      where status = 'active' and id <> $1`,
    [a.adCampaignId],
  );
  const otherBudgets = int(others.rows[0]!.total);
  if (otherBudgets + a.amountCents > g.dailyAdCapCents) {
    throw new Denied(
      "over_daily_ad_cap",
      `${cents(otherBudgets + a.amountCents)} total daily budget, cap ${cents(g.dailyAdCapCents)}`,
    );
  }
  const month = await t.query<{ total: string | null }>(
    `select coalesce(sum(spend_cents), 0) total from ad_metrics where bucket_start >= ${monthStart}`,
  );
  const monthSpend = int(month.rows[0]!.total);
  if (monthSpend + a.amountCents > g.monthlyAdCapCents) {
    throw new Denied("over_monthly_ad_cap", `${cents(monthSpend)} spent this month, cap ${cents(g.monthlyAdCapCents)}`);
  }
  if (a.amountCents > g.adBudgetApprovalOverCents) {
    if (!a.approvalId) {
      throw new Denied("needs_approval", `daily budget over ${cents(g.adBudgetApprovalOverCents)} needs approval`);
    }
    await checkApproval(t, a.approvalId, "scale_ad_budget", a.amountCents, { adCampaignId: a.adCampaignId });
    return a.approvalId;
  }
  return null;
}

/** An approval is valid once: approved, unexpired at decision time, same action and target, amount covered. */
async function checkApproval(
  t: Db,
  approvalId: string,
  action: string,
  amount: number,
  target: Record<string, string>,
): Promise<void> {
  const { rows } = await t.query<{
    action: string;
    status: string;
    amount_cents: string | null;
    payload: Record<string, unknown>;
    used: boolean;
  }>(
    `select a.action, a.status, a.amount_cents, a.payload,
            exists (select 1 from spend_ledger l where l.approval_id = a.id) used
       from approvals a where a.id = $1`,
    [approvalId],
  );
  const a = rows[0];
  const bad = (why: string) => new Denied("invalid_approval", why);
  if (!a) throw bad("approval not found");
  if (a.action !== action) throw bad(`approval is for ${a.action}`);
  if (a.status !== "approved") throw bad(`approval is ${a.status}`);
  if (a.used) throw bad("approval was already used");
  const approvedAmount = intOrNull(a.amount_cents);
  if (approvedAmount === null || approvedAmount < amount) throw bad("approved amount is lower");
  for (const [k, v] of Object.entries(target)) {
    if (a.payload?.[k] !== v) throw bad(`approval is for a different ${k}`);
  }
}

async function sumLedger(t: Db, kind: string, sinceSql: string): Promise<number> {
  const { rows } = await t.query<{ total: string }>(
    `select coalesce(sum(amount_cents), 0) total from spend_ledger where kind = $1 and created_at >= ${sinceSql}`,
    [kind],
  );
  return int(rows[0]!.total);
}

async function sumLedgerSince(t: Db, kind: string, since: Date): Promise<number> {
  const { rows } = await t.query<{ total: string }>(
    "select coalesce(sum(amount_cents), 0) total from spend_ledger where kind = $1 and created_at >= $2",
    [kind, since],
  );
  return int(rows[0]!.total);
}

interface Snapshot {
  stripeAvailableCents: number;
  supplierWalletCents: number;
  takenAt: Date;
  ageMinutes: number;
}

async function latestSnapshot(t: Db): Promise<Snapshot | null> {
  const { rows } = await t.query<{
    stripe_available_cents: string;
    supplier_wallet_cents: string;
    taken_at: Date;
    age_minutes: string;
  }>(
    `select stripe_available_cents, supplier_wallet_cents, taken_at,
            extract(epoch from now() - taken_at) / 60 age_minutes
       from cash_snapshots order by taken_at desc, id desc limit 1`,
  );
  const r = rows[0];
  if (!r) return null;
  return {
    stripeAvailableCents: int(r.stripe_available_cents),
    supplierWalletCents: int(r.supplier_wallet_cents),
    takenAt: r.taken_at,
    ageMinutes: Number(r.age_minutes),
  };
}
