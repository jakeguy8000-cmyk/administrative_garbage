import { applyBp, toBp } from "./bp.js";
import { unitEconomics } from "./economics.js";
import type { PricingRules } from "./types.js";

export type Discount = { pctOff: number } | { amountOffCents: number };

export interface DiscountCheck {
  allowed: boolean;
  /** Lowest net margin (bp) across the variants the code applies to. */
  worstNetMarginBp: number | null;
  failingSkus: string[];
}

export function discountedPrice(priceCents: number, d: Discount): number {
  const off = "pctOff" in d ? applyBp(priceCents, toBp(d.pctOff)) : d.amountOffCents;
  return Math.max(0, priceCents - off);
}

/**
 * The margin lock for discount codes: a code is allowed only if every variant it
 * applies to still meets the net margin floor after the discount (CLAUDE.md section 3 and 4).
 */
export function checkDiscount(
  variants: { sku: string; priceCents: number; landedCents: number }[],
  d: Discount,
  rules: PricingRules,
): DiscountCheck {
  if (variants.length === 0) return { allowed: false, worstNetMarginBp: null, failingSkus: [] };
  let worst: number | null = null;
  const failingSkus: string[] = [];
  for (const v of variants) {
    const p = discountedPrice(v.priceCents, d);
    if (p === 0) {
      failingSkus.push(v.sku);
      continue;
    }
    const e = unitEconomics(p, v.landedCents, rules);
    worst = worst === null ? e.netMarginBp : Math.min(worst, e.netMarginBp);
    if (!e.meetsNet || !e.meetsGross) failingSkus.push(v.sku);
  }
  return { allowed: failingSkus.length === 0, worstNetMarginBp: worst, failingSkus };
}
