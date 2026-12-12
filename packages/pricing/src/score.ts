import { BP, toBp } from "./bp.js";
import { unitEconomics } from "./economics.js";
import { floorPrice, roundUpTo99 } from "./floor.js";
import type { PricingRules } from "./types.js";

/** Product traits that admission rejects outright (CLAUDE.md section 5). */
export const HIGH_RETURN_ATTRS = ["fragile", "liquid", "battery", "sized_apparel"] as const;
export const RESTRICTED_ATTRS = ["supplement", "cosmetic_claims", "medical", "childrens_certified", "weapon", "branded"] as const;

export interface AdmissionRules extends PricingRules {
  maxShipDays: number;
  maxExpectedReturnRate: number;
  maxSingleOrderCogsCents: number;
  /** ASSUMPTION 0.20: the floor may sit at most 20% above the median competitor price. */
  maxFloorPremium: number;
  /** ASSUMPTION 70. */
  minScore: number;
}

export interface CandidateInput {
  landedCents: number;
  shipDaysMax: number | null;
  /** Median price of the same item elsewhere; null when nobody has looked yet. */
  competitorMedianCents: number | null;
  attributes: string[];
  isFragile: boolean;
  expectedReturnRate: number | null;
  supplierStatus: string;
  supplierStock: number;
  safetyStock: number;
  /** 0 (open) to 100 (saturated). */
  saturationScore: number | null;
  supplierOnTimeRate: number | null;
  supplierDefectRate: number | null;
  /** 0 to 1: how well the product shows off in a short video. */
  contentPotential: number | null;
}

export interface ScoreBreakdown {
  netMargin: number;
  shippingSpeed: number;
  lowSaturation: number;
  supplierReliability: number;
  contentPotential: number;
}

export interface Evaluation {
  decision: "approved" | "rejected";
  reasons: string[];
  /** 0-100, two decimals. 0 when the candidate is rejected before scoring. */
  score: number;
  breakdown: ScoreBreakdown | null;
  /** The price we would launch at: the .99 at or under the competitor median, never under the floor. */
  priceCents: number | null;
  floorCents: number | null;
  netMarginBp: number | null;
}

/** Weights from CLAUDE.md section 5 (ASSUMPTIONS to tune with real data). */
export const SCORE_WEIGHTS: ScoreBreakdown = { netMargin: 35, shippingSpeed: 20, lowSaturation: 20, supplierReliability: 15, contentPotential: 10 };

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/** Largest .99 price at or under `cents`. */
export function roundDownTo99(cents: number): number {
  const up = roundUpTo99(cents);
  return up === cents ? cents : up - 100;
}

/**
 * Admission check and score for one candidate (CLAUDE.md section 5). Pure: every reason is
 * returned, so a rejected product's record shows all the rules it broke, not just the first.
 */
export function evaluateCandidate(c: CandidateInput, r: AdmissionRules): Evaluation {
  const reasons: string[] = [];
  const attrs = new Set(c.attributes.map((a) => a.toLowerCase()));
  if (c.isFragile) attrs.add("fragile");

  if (c.shipDaysMax === null) reasons.push("no freight quote to the target market yet");
  else if (c.shipDaysMax > r.maxShipDays) reasons.push(`ships in up to ${c.shipDaysMax} days, over the ${r.maxShipDays}-day limit`);

  for (const a of HIGH_RETURN_ATTRS) if (attrs.has(a)) reasons.push(`high-return category: ${a}`);
  for (const a of RESTRICTED_ATTRS) if (attrs.has(a)) reasons.push(`restricted: ${a}`);
  if (c.expectedReturnRate !== null && c.expectedReturnRate > r.maxExpectedReturnRate) {
    reasons.push(`expected return rate ${(c.expectedReturnRate * 100).toFixed(1)}% is over ${(r.maxExpectedReturnRate * 100).toFixed(1)}%`);
  }
  if (c.supplierStatus !== "active") reasons.push(`supplier is ${c.supplierStatus}, not active`);
  if (c.supplierStock < 5 * c.safetyStock) reasons.push(`supplier stock ${c.supplierStock} is under 5x safety stock (${5 * c.safetyStock})`);
  if (c.landedCents > r.maxSingleOrderCogsCents) reasons.push(`landed cost $${(c.landedCents / 100).toFixed(2)} is over the single-order cap`);

  const floor = floorPrice(c.landedCents, r).floorCents;
  let price: number | null = null;
  let netMarginBp: number | null = null;
  if (floor === null) {
    reasons.push("can never meet the net margin floor");
  } else {
    if (c.competitorMedianCents === null) {
      reasons.push("no competitor price recorded, so demand at our floor is unknown");
    } else if (floor * BP > c.competitorMedianCents * (BP + toBp(r.maxFloorPremium))) {
      reasons.push(`floor $${(floor / 100).toFixed(2)} is more than ${Math.round(r.maxFloorPremium * 100)}% above the competitor median $${(c.competitorMedianCents / 100).toFixed(2)}`);
    }
    price = c.competitorMedianCents !== null ? Math.max(floor, roundDownTo99(c.competitorMedianCents)) : floor;
    const e = unitEconomics(price, c.landedCents, r);
    netMarginBp = e.netMarginBp;
    if (!e.meetsGross) reasons.push("gross margin under the floor at the launch price");
    if (!e.meetsNet) reasons.push("net margin under the floor at the launch price");
  }

  if (reasons.length) return { decision: "rejected", reasons, score: 0, breakdown: null, priceCents: price, floorCents: floor, netMarginBp };

  // Each part is 0..1, then weighted. Unknown inputs score a neutral 0.5 rather than a guess.
  const minNet = toBp(r.minNetMargin);
  const parts: ScoreBreakdown = {
    netMargin: clamp01((netMarginBp! - minNet) / 2500), // full marks at 25 points over the floor
    shippingSpeed: clamp01((r.maxShipDays - c.shipDaysMax!) / Math.max(1, r.maxShipDays - 5)), // full marks at 5 days
    lowSaturation: c.saturationScore === null ? 0.5 : clamp01(1 - c.saturationScore / 100),
    supplierReliability:
      c.supplierOnTimeRate === null && c.supplierDefectRate === null
        ? 0.5
        : clamp01(c.supplierOnTimeRate ?? 0.5) * clamp01(1 - (c.supplierDefectRate ?? 0) / 0.05),
    contentPotential: c.contentPotential === null ? 0.5 : clamp01(c.contentPotential),
  };
  const raw =
    parts.netMargin * SCORE_WEIGHTS.netMargin +
    parts.shippingSpeed * SCORE_WEIGHTS.shippingSpeed +
    parts.lowSaturation * SCORE_WEIGHTS.lowSaturation +
    parts.supplierReliability * SCORE_WEIGHTS.supplierReliability +
    parts.contentPotential * SCORE_WEIGHTS.contentPotential;
  const score = Math.round(raw * 100) / 100;
  const round = (x: number) => Math.round(x * 1000) / 1000;
  const breakdown: ScoreBreakdown = {
    netMargin: round(parts.netMargin),
    shippingSpeed: round(parts.shippingSpeed),
    lowSaturation: round(parts.lowSaturation),
    supplierReliability: round(parts.supplierReliability),
    contentPotential: round(parts.contentPotential),
  };
  if (score < r.minScore) {
    return { decision: "rejected", reasons: [`score ${score.toFixed(1)} is under ${r.minScore}`], score, breakdown, priceCents: price, floorCents: floor, netMarginBp };
  }
  return { decision: "approved", reasons: [], score, breakdown, priceCents: price, floorCents: floor, netMarginBp };
}
