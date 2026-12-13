import { guard, int, raiseAlert, silentNotifier, type Db, type Notifier } from "@ds/core";
import { scaleCampaign, type AdsApi } from "../jobs/marketing.js";

export interface ApplyDeps {
  ads?: AdsApi | null;
  stripe?: { refund(paymentIntentId: string, amountCents: number, idempotencyKey: string): Promise<string> } | null;
  notifier?: Notifier;
}

interface ApprovalRow {
  id: string;
  action: string;
  status: string;
  payload: Record<string, any>;
  amount_cents: string | null;
}

/**
 * Carries out an approved request. Money still goes through guard(), which checks the approval
 * again (approved, unused, same target, amount covered), so a replayed button press does nothing.
 */
export async function applyApproval(db: Db, approvalId: string, deps: ApplyDeps = {}): Promise<string> {
  const notifier = deps.notifier ?? silentNotifier;
  const a = (await db.query<ApprovalRow>("select id, action::text, status::text, payload, amount_cents from approvals where id = $1", [approvalId])).rows[0];
  if (!a) return "not found";
  if (a.status !== "approved") return `not approved (${a.status})`;
  const p = a.payload ?? {};

  switch (a.action) {
    case "raise_cap": {
      if (p.kind !== "unlock_ads") break;
      await db.tx(async (t) => {
        // Caps come from the approved payload only. ads_enabled stays a switch the breakers can flip.
        await t.query("update guardrails set monthly_ad_cap_cents = $1, daily_ad_cap_cents = $2, updated_at = now(), updated_by = $3", [
          int(p.monthlyCapCents), int(p.dailyCapCents), `approval:${a.id}`,
        ]);
        await t.query("update system_state set ads_enabled = true, ads_unlocked_at = coalesce(ads_unlocked_at, now()), updated_at = now()");
      });
      await raiseAlert(db, { severity: "info", kind: "ads_unlocked", message: `Ads unlocked with a $${(int(p.monthlyCapCents) / 100).toFixed(2)} monthly cap. Shadow mode first.` }, notifier);
      return "ads unlocked";
    }
    case "scale_ad_budget": {
      if (!deps.ads) return "no ad platform connected: change the budget by hand";
      const c = (await db.query<{ platform: string; external_campaign_id: string; external_adset_id: string | null }>(
        "select platform::text, external_campaign_id, external_adset_id from ad_campaigns where id = $1 and status = 'active'", [p.adCampaignId],
      )).rows[0];
      if (!c) return "campaign is no longer active";
      const r = await scaleCampaign(db, deps.ads, String(p.adCampaignId),
        { platform: c.platform, externalCampaignId: c.external_campaign_id, externalAdsetId: c.external_adset_id },
        int(p.toCents), `ad-scale-approval-${a.id}`, a.id, notifier);
      if (r === "executed" && p.decisionId) await db.query("update ad_decisions set executed_at = now() where id = $1", [p.decisionId]);
      return `budget change ${r}`;
    }
    case "onboard_supplier": {
      const r = await db.query(
        "update suppliers set status = 'active', approval_id = $2, updated_at = now() where id = $1 and status = 'pending_approval'",
        [p.supplierId, a.id],
      );
      if (!r.rowCount) return "supplier is no longer waiting for approval";
      await raiseAlert(db, { severity: "info", kind: "supplier_onboarded", message: `Supplier ${String(p.supplierId)} is active` }, notifier);
      return `supplier active (id ${String(p.supplierId)})`;
    }
    case "release_held_order": {
      const r = await db.query("update orders set status = 'paid', hold_reason = null, updated_at = now() where id = $1 and status = 'held'", [p.orderId]);
      return r.rowCount ? "order released to the fulfillment queue" : "order is no longer held";
    }
    case "refund": {
      if (!deps.stripe) return "refunds are not configured";
      const o = (await db.query<{ stripe_payment_intent_id: string | null }>("select stripe_payment_intent_id from orders where id = $1", [p.orderId])).rows[0];
      if (!o?.stripe_payment_intent_id) return "order has no payment to refund";
      const amount = int(a.amount_cents);
      const pi = o.stripe_payment_intent_id;
      const key = `refund-approval-${a.id}`;
      const r = await guard(db, { kind: "refund", amountCents: amount, orderId: String(p.orderId), idempotencyKey: key, approvalId: a.id },
        () => deps.stripe!.refund(pi, amount, key), { notifier });
      return r.status === "denied" ? `refund denied: ${r.detail}` : `refund ${r.status}`;
    }
  }
  await raiseAlert(db, { severity: "warning", kind: "approval_manual", message: `Approved ${a.action} ${a.id.slice(0, 8)}: this one is applied by hand` }, notifier);
  return "approved; apply it by hand";
}
