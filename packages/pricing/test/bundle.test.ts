import { describe, expect, it } from "vitest";
import { offeredTiers, unitEconomics, unitPriceForQty, type PricingRules } from "../src/index.js";

const rules: PricingRules = {
  minGrossMargin: 0.6, minNetMargin: 0.3, paymentFeePct: 0.029, paymentFeeFixedCents: 30,
  refundReservePct: 0.03, chargebackReservePct: 0.005, plannedCacPct: 0,
};
const tiers = [{ qty: 2, pctOff: 0.1 }, { qty: 3, pctOff: 0.15 }];

describe("bundle tiers", () => {
  it("offers only tiers that keep both margin floors", () => {
    // $34.99 on $12 landed: 10% off = $31.49 (gross 61.9%), 15% off = $29.74 (gross 59.6%: refused)
    const t = offeredTiers(3499, 1200, tiers, rules);
    expect(t.map((x) => [x.qty, x.unitPriceCents])).toEqual([[2, 3149]]);
  });

  it("offers nothing on a product already at its floor", () => {
    expect(offeredTiers(3099, 1200, tiers, rules)).toEqual([]);
  });

  it("prices a quantity at the best tier it reaches", () => {
    expect(unitPriceForQty(4999, 1200, 1, tiers, rules)).toBe(4999);
    expect(unitPriceForQty(4999, 1200, 2, tiers, rules)).toBe(4499);
    expect(unitPriceForQty(4999, 1200, 5, tiers, rules)).toBe(4249);
  });

  it("every offered tier passes the full unit economics check", () => {
    for (let price = 1500; price < 9000; price += 113) {
      for (const t of offeredTiers(price, 1200, tiers, rules)) {
        const e = unitEconomics(t.unitPriceCents, 1200, rules);
        expect(e.meetsGross && e.meetsNet).toBe(true);
      }
    }
  });
});
