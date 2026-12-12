import { BP, assertCents, toBp } from "./bp.js";
import { floorPrice } from "./floor.js";
import type { RepriceRules } from "./types.js";

export interface RepriceInput {
  currentPriceCents: number;
  newLandedCents: number;
  /** Lowest landed cost recorded in the last 24 hours (null if no history). */
  landed24hAgoCents: number | null;
}

export type RepriceDecision =
  | { action: "keep"; floorCents: number; priceCents: number }
  | { action: "raise"; floorCents: number; priceCents: number; fromCents: number }
  | { action: "pause"; reason: "cost_jump" | "unsellable"; floorCents: number | null; jumpBp?: number };

/**
 * What to do after a supplier cost or shipping change (CLAUDE.md section 6).
 * Repricing never lowers a price on its own; it only raises it to meet a new floor.
 */
export function decideReprice(input: RepriceInput, rules: RepriceRules): RepriceDecision {
  assertCents("currentPriceCents", input.currentPriceCents);
  const { floorCents } = floorPrice(input.newLandedCents, rules);
  if (floorCents === null) return { action: "pause", reason: "unsellable", floorCents: null };

  const base = input.landed24hAgoCents;
  if (base !== null && base > 0 && input.newLandedCents > base) {
    const jumpBp = Math.floor(((input.newLandedCents - base) * BP) / base);
    if (jumpBp > toBp(rules.maxCostJump24h)) {
      return { action: "pause", reason: "cost_jump", floorCents, jumpBp };
    }
  }

  if (input.currentPriceCents < floorCents) {
    return { action: "raise", floorCents, priceCents: floorCents, fromCents: input.currentPriceCents };
  }
  return { action: "keep", floorCents, priceCents: input.currentPriceCents };
}
