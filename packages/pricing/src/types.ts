/** The guardrail values the pricing math needs. Rates are fractions (0.30 = 30%). */
export interface PricingRules {
  minGrossMargin: number;
  minNetMargin: number;
  paymentFeePct: number;
  paymentFeeFixedCents: number;
  refundReservePct: number;
  chargebackReservePct: number;
  /** Planned acquisition cost as a share of price. 0 while traffic is organic only. */
  plannedCacPct: number;
}

/** Repricing rules on top of the margin rules. */
export interface RepriceRules extends PricingRules {
  /** A landed-cost rise above this share within 24 hours pauses the product instead of repricing. */
  maxCostJump24h: number;
}
