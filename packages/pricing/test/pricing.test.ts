import { describe, expect, it } from "vitest";
import {
  checkDiscount,
  decideReprice,
  discountedPrice,
  floorPrice,
  paymentFeeCents,
  roundUpTo99,
  unitEconomics,
  type RepriceRules,
} from "../src/index.js";

// The defaults in the guardrails table (CLAUDE.md section 4).
const rules: RepriceRules = {
  minGrossMargin: 0.6,
  minNetMargin: 0.3,
  paymentFeePct: 0.029,
  paymentFeeFixedCents: 30,
  refundReservePct: 0.03,
  chargebackReservePct: 0.005,
  plannedCacPct: 0,
  maxCostJump24h: 0.15,
};

describe("roundUpTo99", () => {
  it("rounds up to the next .99", () => {
    expect(roundUpTo99(3000)).toBe(3099);
    expect(roundUpTo99(3099)).toBe(3099);
    expect(roundUpTo99(3100)).toBe(3199);
    expect(roundUpTo99(0)).toBe(99);
  });
});

describe("floorPrice", () => {
  it("uses exact integer math (1200 / 0.4 is 3000, not 3001)", () => {
    const f = floorPrice(1200, rules);
    expect(f.grossFloorCents).toBe(3000);
    expect(f.floorCents).toBe(3099);
  });

  it("takes the net floor when planned CAC makes it the binding one", () => {
    const f = floorPrice(1200, { ...rules, plannedCacPct: 0.25 });
    // net denominator = 1 - .029 - .03 - .005 - .25 - .30 = 0.386 -> (1200+30)/0.386 = 3186.53
    expect(f.netFloorCents).toBe(3187);
    expect(f.floorCents).toBe(3199);
  });

  it("marks a product unsellable when the net margin cannot be met at any price", () => {
    const f = floorPrice(1200, { ...rules, plannedCacPct: 0.7 });
    expect(f.floorCents).toBeNull();
  });

  it("rejects floats and negative costs", () => {
    expect(() => floorPrice(12.5, rules)).toThrow(RangeError);
    expect(() => floorPrice(-1, rules)).toThrow(RangeError);
  });

  it("always yields a price that meets both floors", () => {
    for (let landed = 1; landed <= 20_000; landed += 37) {
      const f = floorPrice(landed, rules);
      const e = unitEconomics(f.floorCents!, landed, rules);
      expect(e.meetsGross && e.meetsNet).toBe(true);
    }
  });
});

describe("unitEconomics: the CLAUDE.md worked example", () => {
  const e = unitEconomics(3499, 1200, rules);
  it("matches every figure in the rulebook table", () => {
    expect(e.feeCents).toBe(131);
    expect(e.reserveCents).toBe(122);
    expect(e.grossMarginBp).toBe(6570);
    expect(e.netMarginBp).toBe(5847); // 58.5%
    expect(e.breakevenCpaCents).toBe(2046);
    expect(e.maxCpaCents).toBe(996);
    expect(e.breakevenRoasX100).toBe(171);
    expect(e.targetRoasX100).toBe(351);
    expect(e.meetsGross).toBe(true);
    expect(e.meetsNet).toBe(true);
  });

  it("computes the Stripe fee with half-up rounding", () => {
    expect(paymentFeeCents(3499, rules)).toBe(131); // 101.47 + 30
    expect(paymentFeeCents(1000, rules)).toBe(59);
  });
});

describe("decideReprice", () => {
  it("raises the price to the new floor when cost rises", () => {
    const d = decideReprice({ currentPriceCents: 3099, newLandedCents: 1300, landed24hAgoCents: 1200 }, rules);
    expect(d).toEqual({ action: "raise", floorCents: 3299, priceCents: 3299, fromCents: 3099 });
  });

  it("never lowers a price when cost falls", () => {
    const d = decideReprice({ currentPriceCents: 3499, newLandedCents: 900, landed24hAgoCents: 1200 }, rules);
    expect(d.action).toBe("keep");
    if (d.action === "keep") expect(d.priceCents).toBe(3499);
  });

  it("pauses instead of repricing on a cost jump over 15% in 24 hours", () => {
    const d = decideReprice({ currentPriceCents: 3499, newLandedCents: 1400, landed24hAgoCents: 1200 }, rules);
    expect(d.action).toBe("pause");
    if (d.action === "pause") {
      expect(d.reason).toBe("cost_jump");
      expect(d.jumpBp).toBe(1666);
    }
  });

  it("allows exactly 15% without pausing", () => {
    const d = decideReprice({ currentPriceCents: 3499, newLandedCents: 1380, landed24hAgoCents: 1200 }, rules);
    expect(d.action).not.toBe("pause");
  });
});

describe("checkDiscount (margin lock for codes)", () => {
  const variants = [
    { sku: "A", priceCents: 3499, landedCents: 1200 },
    { sku: "B", priceCents: 3099, landedCents: 1200 },
  ];

  it("allows a code that keeps every variant above both floors", () => {
    const c = checkDiscount([variants[0]!], { pctOff: 0.1 }, rules);
    expect(c.allowed).toBe(true);
  });

  it("refuses a code that drops any variant below a floor", () => {
    const c = checkDiscount(variants, { pctOff: 0.1 }, rules);
    expect(c.allowed).toBe(false);
    expect(c.failingSkus).toEqual(["B"]);
  });

  it("refuses a code that makes an item free", () => {
    expect(discountedPrice(3499, { amountOffCents: 5000 })).toBe(0);
    expect(checkDiscount(variants, { amountOffCents: 5000 }, rules).allowed).toBe(false);
  });
});
