import { applyBp, toBp } from "./bp.js";
import { unitEconomics } from "./economics.js";
import type { PricingRules } from "./types.js";

export interface BundleTier {
  qty: number;
  /** Discount on each unit when buying at least `qty`. */
  pctOff: number;
}

export interface OfferedTier {
  qty: number;
  pctOff: number;
  unitPriceCents: number;
  netMarginBp: number;
}

/**
 * Volume bundles (CLAUDE.md section 3, margin lock): a tier is offered only if the
 * discounted unit price still meets both margin floors. Each extra unit is costed at the
 * full landed cost (its own shipping), which is the conservative assumption.
 */
export function offeredTiers(priceCents: number, landedCents: number, tiers: BundleTier[], rules: PricingRules): OfferedTier[] {
  const out: OfferedTier[] = [];
  for (const t of [...tiers].sort((a, b) => a.qty - b.qty)) {
    if (!Number.isSafeInteger(t.qty) || t.qty < 2) continue;
    const unit = priceCents - applyBp(priceCents, toBp(t.pctOff));
    if (unit <= 0) continue;
    const e = unitEconomics(unit, landedCents, rules);
    if (e.meetsGross && e.meetsNet) out.push({ qty: t.qty, pctOff: t.pctOff, unitPriceCents: unit, netMarginBp: e.netMarginBp });
  }
  return out;
}

/** The unit price for a quantity: the best offered tier the quantity reaches, else list price. */
export function unitPriceForQty(priceCents: number, landedCents: number, qty: number, tiers: BundleTier[], rules: PricingRules): number {
  const reached = offeredTiers(priceCents, landedCents, tiers, rules).filter((t) => qty >= t.qty);
  return reached.length ? reached[reached.length - 1]!.unitPriceCents : priceCents;
}
