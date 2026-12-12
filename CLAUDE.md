# CLAUDE.md: profit-first dropshipping system

This file is the rulebook for every session that writes code in this repository.
The rules below are business rules, not style preferences. If a task conflicts with
a rule, stop and ask Jake. Do not "temporarily" relax a rule to make a test pass.

Status: v1.2 (approved by Jake 2026-12-12; Phase 2 refinements to the cash gate and breakers; Phase 3 adds bundle tiers and the 30-day return window). Values marked ASSUMPTION are
defaults until Jake confirms them.

## 1. Objective

The only objective is realized net profit:

    net_profit = revenue (excl. tax) - COGS - supplier shipping - payment fees
                 - refunds - chargebacks (amount + fee) - ad spend - overhead

Revenue that has not settled, profit the ad platform reports, and "projected" profit
are not profit. Decisions use settled Stripe data and actual supplier charges.

## 2. Starting conditions (they shape every rule)

- Starting capital is $0. Nothing may require money that the business has not already earned.
- Traffic is organic at launch (short-form video, SEO, Pinterest). Paid ads are built but locked.
- Hosting must stay on free tiers until the trailing 30-day net profit pays for an upgrade.
- Cash arrives late: Stripe holds the first payout for 7 to 14 days, and later payouts
  still lag. Suppliers want payment when the order is placed. The cash gap is the main
  operating constraint, so fulfillment is cash-gated (section 7).

## 3. Engineering non-negotiables

1. Money is integer cents everywhere (`bigint` in Postgres, `number` holding an integer in
   TypeScript, never a float). Rates are fractions (`0.30`), stored as `numeric`.
2. All margin, price, CPA and ROAS math lives in one pure package, `packages/pricing`.
   Nothing else computes a price. It has no I/O, and every function has unit tests,
   including the worked example in section 4.
3. Thresholds come from the `guardrails` table, never from constants in code. Tests may
   construct their own guardrail objects.
4. Every money-moving action (supplier order, refund, ad budget change, discount code)
   goes through `guard()` in `packages/guardrails`, which checks caps, the kill switch and
   approvals, then writes `spend_ledger` in the same transaction. No exceptions.
5. Fail closed. If data is missing, stale (older than `stale_data_minutes`), or an API call
   errors, the system does not act: it does not publish, place orders, raise budgets or
   refund. It raises an alert.
6. Webhooks are written to `webhook_events` first and processed after, deduplicated by
   provider event id. Every handler is idempotent and safe to replay.
7. Outbound calls that spend money carry an idempotency key derived from our record id.
8. Secrets live in the host's secret store. The database stores only the secret's name.
9. The database enforces the margin lock (`price_at_or_above_floor`) and the stock gate
   trigger. Do not drop or weaken these constraints.
10. Only Jake changes guardrail values, through an approval of action `change_guardrail`.

## 4. Unit economics and the price floor

Definitions, per variant, using `guardrails`:

    L   = landed cost = supplier_cost + supplier_shipping
    fee = P * payment_fee_pct + payment_fee_fixed
    res = P * (refund_reserve_pct + chargeback_reserve_pct)
    cac = P * planned_cac_pct            (0 while traffic is organic only)

    gross_margin = (P - L) / P
    net_margin   = (P - L - fee - res - cac) / P

The floor price is the lowest P that satisfies BOTH:

    gross:  P >= L / (1 - min_gross_margin)
    net:    P >= (L + payment_fee_fixed) / (1 - payment_fee_pct - refund_reserve_pct
                                            - chargeback_reserve_pct - planned_cac_pct
                                            - min_net_margin)

    floor = max(gross, net), rounded UP to the next price ending in .99

If the net denominator is 0 or negative, the product is unsellable: reject it.

Price selection: `price = max(floor, target_price)`, where target_price comes from the
scoring step (competitor price minus a small undercut, never below floor). The pricing
package writes both `floor_price_cents` and `price_cents`; the database refuses a price
below the floor.

Ad metrics derived from the same inputs:

    breakeven_cpa = P - L - fee - res               (net profit = 0)
    max_cpa       = breakeven_cpa - P * min_net_margin
    breakeven_roas = P / breakeven_cpa
    target_roas    = P / max_cpa

Worked example (must be a unit test; figures use the integer-cent math of `packages/pricing`). L = $12.00 ($8 item + $4 shipping), P = $34.99,
fee 2.9% + $0.30, refund reserve 3%, chargeback reserve 0.5%:

| Metric | Value |
|---|---|
| Payment fee | $1.31 |
| Refund and chargeback reserve | $1.22 |
| Gross margin | 65.7% (passes 60%) |
| Net margin with no ad spend | 58.5% (passes 30%) |
| Break-even CPA | $20.46 |
| Max CPA at 30% net | $9.96 |
| Break-even ROAS / target ROAS | 1.71 / 3.51 |

## 5. Product admission (scoring engine)

A candidate is rejected, with every reason recorded in `rejection_reasons`, if ANY of:

- `ship_days_max` to the target market is over `max_ship_days` (default 10).
- Floor price is more than 20% above the median competitor price (ASSUMPTION): it will not sell.
- Gross margin at the chosen price is under `min_gross_margin` (60%), or net under `min_net_margin` (30%).
- Fragile, liquid, battery-powered, sized clothing or shoes (high return categories), or
  `expected_return_rate` over `max_expected_return_rate` (5%).
- Restricted categories: anything regulated (supplements, cosmetics making claims, medical
  devices, children's products needing certification, weapons), branded or trademarked goods.
- Supplier stock under 5x `safety_stock`, or the supplier is not `active`.
- Landed cost over `max_single_order_cogs_cents` (keeps the cash gap small).

Survivors are scored 0 to 100 (weights are ASSUMPTIONS to tune with real data):
net margin 35, shipping speed 20, low saturation 20, supplier reliability 15, content
potential for organic video 10. Score at least 70 to move to `approved`. Publishing an
`approved` product is automatic only if every rule above still holds at publish time.

## 6. Pricing and inventory sync

- Supplier stock and cost are polled every 15 minutes (CJ webhooks are used when they arrive;
  polling is the safety net).
- Cost or shipping change: recompute the floor. If price < new floor, raise the price to the
  new floor (repricing never lowers a price automatically). Log every change in `price_history`.
- Cost up more than 15% in 24 hours (ASSUMPTION): pause the product and alert instead of repricing.
- Stock at or under `safety_stock`: the trigger sets `is_purchasable = false`; the storefront
  shows "sold out". A sweeper job also flips any variant whose `last_synced_at` is stale.
- A product with no purchasable variants is `paused`. It returns to `published` only after
  two consecutive healthy syncs.

## 7. Fulfillment and the cash gate

On `checkout.session.completed`:

1. Record the order and items with landed-cost snapshots. Reject if the event is a replay.
2. Hold the order (`held`, alert Jake) if: shipping country is not a target market, the
   billing and shipping country differ and Stripe Radar risk is elevated, the current landed
   cost is more than 10% over the snapshot, or order COGS exceeds `max_single_order_cogs_cents`.
3. Cash gate: place the supplier order only if
   `supplier_wallet (latest snapshot) - supplier payments since that snapshot - cash_floor >= order COGS`
   and today's supplier payouts plus this order stay under `daily_supplier_payout_cap_cents`.
   The supplier wallet is the money CJ can actually charge; Jake tops it up from Stripe payouts.
   Otherwise the order waits in `awaiting_funds`, first in first out.
4. Checkout closes automatically (sold out notice, waitlist email capture) when the queue's
   projected ship date would break `promise_ship_days`. Never take money for an order the
   cash position cannot fulfil in time.
5. Record actual COGS and freight from the supplier's response, then sync tracking to the
   customer when the supplier sends it.

## 8. Customer promises and compliance

- The product page and checkout show the real delivery window (handling plus transit, from
  the supplier's data). If an order will miss it, email the customer before the date passes
  and offer a full refund (the FTC Mail Order Rule requires a delay notice and refund option).
- No fake reviews, fake scarcity, fake countdown timers, or invented "was" prices.
- Volume bundles (`guardrails.bundle_tiers`, ASSUMPTION 2 for 10% off, 3 for 15% off) are offered
  only when the discounted unit price still clears both margin floors, costing every extra unit
  at its full landed cost. The browser never sets a price: checkout recomputes it.
- Returns: 30 days from delivery (ASSUMPTION). Damaged, defective or wrong items are refunded or
  replaced at our cost. Policy pages are generated from these settings and need Jake's review.
  `compare_at_price_cents` must be a price we actually charged or a sourced competitor price.
- Marketing email goes only to people who opted in, with an unsubscribe link in every message.
- Collect sales tax where required. Tax rules are Jake's call with an accountant.

## 9. Support routing

- "Where is my order?" messages with a matched order get an automatic reply with live
  tracking status and the promised date.
- Everything else, and any message mentioning a refund, damage, a dispute, a chargeback, a
  lawyer or a regulator, goes to the human queue and alerts Jake.
- Refunds up to `refund_auto_max_cents` (ASSUMPTION $25) are automatic only when the order is
  past its promised date or the supplier confirmed it lost; anything larger needs approval.
- Every Stripe dispute alerts Jake immediately with the evidence due date.

## 10. Marketing loops

Organic (active from launch): track sales by channel through UTM links on every post and bio
link. A product with 0 sales after 30 days of posting is paused (ASSUMPTION).

Paid ads (locked at launch):

- Ads unlock only when trailing 30-day realized net profit is at least
  `ads_unlock_min_profit_cents` (ASSUMPTION $300) and Jake approves.
- Once unlocked, the monthly ad cap is `ad_budget_share_of_profit` (50%) of trailing 30-day
  net profit, and never above the configured daily and monthly caps.
- Kill rule: pause an ad set whose spend has reached `kill_spend_multiple` (2x) break-even
  CPA with CPA above break-even, measured on our own Stripe-attributed orders, not the
  platform's reported purchases.
- Refund kill: delist a product whose 30-day refund rate exceeds `refund_rate_kill` (5%) with at
  least `refund_kill_min_orders` (20) orders.
- Scale rule: if CPA stayed at or under max CPA for `scale_window_hours` (72) with at least
  `scale_min_purchases` (5), propose a budget increase of `scale_step_pct` (20%) at most once
  per 24 hours. Any daily budget above `ad_budget_approval_over_cents` needs approval.
- Kill and scale run in shadow mode (logged decisions, no actions) for the first 14 days
  after ads unlock.

## 11. Caps, approvals and circuit breakers

Approvals go to Jake on Telegram with Approve and Reject buttons. An approval that expires
(24 hours) counts as rejected.

Needs approval: onboarding a supplier, any guardrail change, refunds over the auto limit,
ad budgets over the approval line, releasing a held order, publishing a product the rules
rejected.

Circuit breakers (each flips `system_state` flags off and alerts Jake; only Jake resets them):

| Trigger | Effect |
|---|---|
| Today's net loss beyond `max_daily_loss_cents` | trading, fulfillment and ads off |
| 30-day dispute rate over `dispute_rate_trip`, once there are 20 orders or 3 disputes | trading off |
| Supplier data stale over `stale_data_minutes` | fulfillment off (repricing keeps running so it can recover) |
| Ad spend today at the daily cap | ads off until tomorrow |
| Stripe available balance below what pending refunds need | refunds queue for approval |
| Free-tier usage above 80% of a limit | alert only |

## 12. Changing this file

Only Jake changes the business rules in this file. A code change that needs a rule change
is proposed in the pull request description, not made silently.
