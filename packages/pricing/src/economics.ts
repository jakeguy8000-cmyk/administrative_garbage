import { BP, applyBp, assertCents, toBp } from "./bp.js";
import type { PricingRules } from "./types.js";

export interface UnitEconomics {
  priceCents: number;
  landedCents: number;
  feeCents: number;
  reserveCents: number;
  plannedCacCents: number;
  /** Margins in basis points (6570 = 65.70%). */
  grossMarginBp: number;
  netMarginBp: number;
  /** Most a sale may cost to acquire before net profit is zero. */
  breakevenCpaCents: number;
  /** Most a sale may cost to acquire while keeping min_net_margin. */
  maxCpaCents: number;
  /** ROAS values x100 (171 = 1.71). null when the CPA allowance is zero or negative. */
  breakevenRoasX100: number | null;
  targetRoasX100: number | null;
  meetsGross: boolean;
  meetsNet: boolean;
}

export function paymentFeeCents(priceCents: number, rules: PricingRules): number {
  return applyBp(priceCents, toBp(rules.paymentFeePct)) + rules.paymentFeeFixedCents;
}

export function unitEconomics(priceCents: number, landedCents: number, rules: PricingRules): UnitEconomics {
  assertCents("priceCents", priceCents);
  assertCents("landedCents", landedCents);
  if (priceCents === 0) throw new RangeError("priceCents must be above 0");

  const feeCents = paymentFeeCents(priceCents, rules);
  const reserveCents = applyBp(priceCents, toBp(rules.refundReservePct) + toBp(rules.chargebackReservePct));
  const plannedCacCents = applyBp(priceCents, toBp(rules.plannedCacPct));

  const grossMarginBp = Math.floor(((priceCents - landedCents) * BP) / priceCents);
  const netCents = priceCents - landedCents - feeCents - reserveCents - plannedCacCents;
  const netMarginBp = Math.floor((netCents * BP) / priceCents);

  const breakevenCpaCents = priceCents - landedCents - feeCents - reserveCents;
  const maxCpaCents = breakevenCpaCents - applyBp(priceCents, toBp(rules.minNetMargin));

  const roas = (cpa: number) => (cpa > 0 ? Math.round((priceCents * 100) / cpa) : null);

  return {
    priceCents,
    landedCents,
    feeCents,
    reserveCents,
    plannedCacCents,
    grossMarginBp,
    netMarginBp,
    breakevenCpaCents,
    maxCpaCents,
    breakevenRoasX100: roas(breakevenCpaCents),
    targetRoasX100: roas(maxCpaCents),
    meetsGross: grossMarginBp >= toBp(rules.minGrossMargin),
    meetsNet: netMarginBp >= toBp(rules.minNetMargin),
  };
}
