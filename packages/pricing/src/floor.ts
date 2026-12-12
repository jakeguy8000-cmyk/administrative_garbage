import { BP, assertCents, ceilDiv, toBp } from "./bp.js";
import type { PricingRules } from "./types.js";

/** Smallest price at or above `cents` that ends in .99. */
export function roundUpTo99(cents: number): number {
  assertCents("price", cents);
  return cents + ((99 - (cents % 100) + 100) % 100);
}

export interface FloorResult {
  /** The floor, rounded up to .99. null means the product can never meet the net margin. */
  floorCents: number | null;
  grossFloorCents: number;
  netFloorCents: number | null;
}

/**
 * The lowest price that meets BOTH the gross and the net margin floors (CLAUDE.md section 4).
 *
 *   gross: P >= L / (1 - min_gross_margin)
 *   net:   P >= (L + fee_fixed) / (1 - fee_pct - refund_res - chargeback_res - cac - min_net_margin)
 */
export function floorPrice(landedCents: number, rules: PricingRules): FloorResult {
  assertCents("landedCents", landedCents);
  assertCents("paymentFeeFixedCents", rules.paymentFeeFixedCents);

  const grossDen = BP - toBp(rules.minGrossMargin);
  if (grossDen <= 0) throw new RangeError("minGrossMargin must be below 100%");
  const grossFloorCents = ceilDiv(landedCents * BP, grossDen);

  const netDen =
    BP -
    toBp(rules.paymentFeePct) -
    toBp(rules.refundReservePct) -
    toBp(rules.chargebackReservePct) -
    toBp(rules.plannedCacPct) -
    toBp(rules.minNetMargin);
  if (netDen <= 0) {
    return { floorCents: null, grossFloorCents, netFloorCents: null };
  }
  const netFloorCents = ceilDiv((landedCents + rules.paymentFeeFixedCents) * BP, netDen);

  return {
    floorCents: roundUpTo99(Math.max(grossFloorCents, netFloorCents)),
    grossFloorCents,
    netFloorCents,
  };
}
