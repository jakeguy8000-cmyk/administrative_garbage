import type { BundleTier, RepriceRules } from "@ds/pricing";
import { int, num, type Db } from "./db.js";

/** Typed copy of the single `guardrails` row. Thresholds come only from here (CLAUDE.md rule 3). */
export interface Guardrails extends RepriceRules {
  storeTimezone: string;
  maxShipDays: number;
  maxExpectedReturnRate: number;
  refundRateKill: number;
  refundKillMinOrders: number;
  killSpendMultiple: number;
  scaleWindowHours: number;
  scaleMinPurchases: number;
  scaleStepPct: number;
  dailyAdCapCents: number;
  monthlyAdCapCents: number;
  adBudgetShareOfProfit: number;
  adsUnlockMinProfitCents: number;
  dailySupplierPayoutCapCents: number;
  maxSingleOrderCogsCents: number;
  refundAutoMaxCents: number;
  adBudgetApprovalOverCents: number;
  maxDailyLossCents: number;
  staleDataMinutes: number;
  disputeRateTrip: number;
  cashFloorCents: number;
  promiseShipDays: number;
  syncBatchSize: number;
  freightRefreshHours: number;
  allowedShipCountries: string[];
  bundleTiers: BundleTier[];
  handlingDays: number;
  checkoutMaxLines: number;
  checkoutMaxQty: number;
  maxFloorPremium: number;
  minAdmissionScore: number;
  organicKillDays: number;
  adsShadowDays: number;
  cartRecoveryEnabled: boolean;
}

export async function loadGuardrails(db: Db): Promise<Guardrails> {
  const { rows } = await db.query<Record<string, unknown>>("select * from guardrails where id");
  const r = rows[0];
  if (!r) throw new Error("guardrails row is missing: refusing to run (fail closed)");
  return {
    storeTimezone: String(r.store_timezone),
    minGrossMargin: num(r.min_gross_margin),
    minNetMargin: num(r.min_net_margin),
    paymentFeePct: num(r.payment_fee_pct),
    paymentFeeFixedCents: int(r.payment_fee_fixed_cents),
    refundReservePct: num(r.refund_reserve_pct),
    chargebackReservePct: num(r.chargeback_reserve_pct),
    plannedCacPct: num(r.planned_cac_pct),
    maxCostJump24h: num(r.max_cost_jump_24h),
    maxShipDays: int(r.max_ship_days),
    maxExpectedReturnRate: num(r.max_expected_return_rate),
    refundRateKill: num(r.refund_rate_kill),
    refundKillMinOrders: int(r.refund_kill_min_orders),
    killSpendMultiple: num(r.kill_spend_multiple),
    scaleWindowHours: int(r.scale_window_hours),
    scaleMinPurchases: int(r.scale_min_purchases),
    scaleStepPct: num(r.scale_step_pct),
    dailyAdCapCents: int(r.daily_ad_cap_cents),
    monthlyAdCapCents: int(r.monthly_ad_cap_cents),
    adBudgetShareOfProfit: num(r.ad_budget_share_of_profit),
    adsUnlockMinProfitCents: int(r.ads_unlock_min_profit_cents),
    dailySupplierPayoutCapCents: int(r.daily_supplier_payout_cap_cents),
    maxSingleOrderCogsCents: int(r.max_single_order_cogs_cents),
    refundAutoMaxCents: int(r.refund_auto_max_cents),
    adBudgetApprovalOverCents: int(r.ad_budget_approval_over_cents),
    maxDailyLossCents: int(r.max_daily_loss_cents),
    staleDataMinutes: int(r.stale_data_minutes),
    disputeRateTrip: num(r.dispute_rate_trip),
    cashFloorCents: int(r.cash_floor_cents),
    promiseShipDays: int(r.promise_ship_days),
    syncBatchSize: int(r.sync_batch_size),
    freightRefreshHours: int(r.freight_refresh_hours),
    allowedShipCountries: (r.allowed_ship_countries as string[]).map((c) => c.toUpperCase()),
    bundleTiers: (r.bundle_tiers as { qty: number; pctOff: number }[]).map((t) => ({ qty: int(t.qty), pctOff: num(t.pctOff) })),
    handlingDays: int(r.handling_days),
    checkoutMaxLines: int(r.checkout_max_lines),
    checkoutMaxQty: int(r.checkout_max_qty),
    maxFloorPremium: num(r.max_floor_premium),
    minAdmissionScore: num(r.min_admission_score),
    organicKillDays: int(r.organic_kill_days),
    adsShadowDays: int(r.ads_shadow_days),
    cartRecoveryEnabled: Boolean(r.cart_recovery_enabled),
  };
}

export interface SystemState {
  tradingEnabled: boolean;
  fulfillmentEnabled: boolean;
  adsEnabled: boolean;
  repricingEnabled: boolean;
  trippedReason: string | null;
  adsUnlockedAt: Date | null;
}

export async function loadSystemState(db: Db, forUpdate = false): Promise<SystemState> {
  const { rows } = await db.query<Record<string, unknown>>(
    `select * from system_state where id${forUpdate ? " for update" : ""}`,
  );
  const r = rows[0];
  if (!r) throw new Error("system_state row is missing: refusing to run (fail closed)");
  return {
    tradingEnabled: Boolean(r.trading_enabled),
    fulfillmentEnabled: Boolean(r.fulfillment_enabled),
    adsEnabled: Boolean(r.ads_enabled),
    repricingEnabled: Boolean(r.repricing_enabled),
    trippedReason: (r.tripped_reason as string | null) ?? null,
    adsUnlockedAt: (r.ads_unlocked_at as Date | null) ?? null,
  };
}
