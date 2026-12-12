import { describe, expect, it } from "vitest";
import { evaluateCandidate, roundDownTo99, type AdmissionRules, type CandidateInput } from "../src/index.js";

const rules: AdmissionRules = {
  minGrossMargin: 0.6,
  minNetMargin: 0.3,
  paymentFeePct: 0.029,
  paymentFeeFixedCents: 30,
  refundReservePct: 0.03,
  chargebackReservePct: 0.005,
  plannedCacPct: 0,
  maxShipDays: 10,
  maxExpectedReturnRate: 0.05,
  maxSingleOrderCogsCents: 6000,
  maxFloorPremium: 0.2,
  minScore: 70,
};

const good: CandidateInput = {
  landedCents: 1600,
  shipDaysMax: 7,
  competitorMedianCents: 5500,
  attributes: [],
  isFragile: false,
  expectedReturnRate: 0.02,
  supplierStatus: "active",
  supplierStock: 500,
  safetyStock: 20,
  saturationScore: 20,
  supplierOnTimeRate: 0.95,
  supplierDefectRate: 0.01,
  contentPotential: 0.8,
};

describe("product admission", () => {
  it("rounds down to .99", () => {
    expect(roundDownTo99(5500)).toBe(5499);
    expect(roundDownTo99(5499)).toBe(5499);
    expect(roundDownTo99(5450)).toBe(5399);
    expect(roundDownTo99(100)).toBe(99);
  });

  it("approves a strong candidate and launches just under the competitor median", () => {
    const e = evaluateCandidate(good, rules);
    expect(e.decision).toBe("approved");
    expect(e.priceCents).toBe(5499);
    expect(e.score).toBeGreaterThanOrEqual(70);
    expect(e.score).toBeLessThanOrEqual(100);
    expect(e.breakdown).not.toBeNull();
  });

  it("never prices under the floor, even when competitors are cheaper", () => {
    const e = evaluateCandidate({ ...good, competitorMedianCents: 4000 }, rules);
    expect(e.priceCents).toBe(e.floorCents);
  });

  it("records every broken rule, not just the first", () => {
    const e = evaluateCandidate(
      { ...good, shipDaysMax: 14, attributes: ["battery", "branded"], supplierStock: 50, supplierStatus: "probation", landedCents: 7000 },
      rules,
    );
    expect(e.decision).toBe("rejected");
    expect(e.reasons.join("|")).toMatch(/14 days/);
    expect(e.reasons.join("|")).toMatch(/battery/);
    expect(e.reasons.join("|")).toMatch(/branded/);
    expect(e.reasons.join("|")).toMatch(/5x safety stock/);
    expect(e.reasons.join("|")).toMatch(/probation/);
    expect(e.reasons.join("|")).toMatch(/single-order cap/);
    expect(e.score).toBe(0);
  });

  it("rejects when the floor is more than 20% over the competitor median", () => {
    // Floor for $16.00 landed is $40.99; 1.2 x $33.00 = $39.60.
    const e = evaluateCandidate({ ...good, competitorMedianCents: 3300 }, rules);
    expect(e.reasons.some((r) => r.includes("above the competitor median"))).toBe(true);
    expect(evaluateCandidate({ ...good, competitorMedianCents: 3500 }, rules).decision).toBe("approved");
  });

  it("rejects without a competitor price or a freight quote", () => {
    expect(evaluateCandidate({ ...good, competitorMedianCents: null }, rules).decision).toBe("rejected");
    expect(evaluateCandidate({ ...good, shipDaysMax: null }, rules).reasons[0]).toMatch(/freight/);
  });

  it("rejects a passing but mediocre product on score", () => {
    const e = evaluateCandidate({ ...good, shipDaysMax: 10, saturationScore: 90, contentPotential: 0.1, supplierOnTimeRate: 0.6, competitorMedianCents: 4200 }, rules);
    expect(e.decision).toBe("rejected");
    expect(e.reasons[0]).toMatch(/score .* is under 70/);
  });
});
