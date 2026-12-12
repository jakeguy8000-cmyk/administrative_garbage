# Profit-first dropshipping system

Phase 2 (core engine): database, supplier sync worker, P&L calculator, and the guardrails
every money-moving action passes through. Phase 3: static storefront, Stripe Checkout and
webhooks, and cash-gated automatic order routing to CJ. Business rules live in [CLAUDE.md](CLAUDE.md).

## Layout

| Path | What it is |
|---|---|
| `packages/pricing` | Pure price, margin, CPA and discount math. No I/O. Integer cents and basis points only. |
| `packages/core` | Database interface, migrations, guardrails loader, `guard()`, circuit breakers, approvals, alerts. |
| `packages/core/migrations` | `0001_init.sql` (Phase 1 schema), `0002_phase2.sql`, `0003_phase3.sql`. |
| `apps/worker` | Cloudflare Worker: CJ client, supplier sync, freight sync, Stripe fee and cash ingestion, P&L rollup, plus the HTTP API and webhooks (`src/http`, `src/shop`). |
| `apps/storefront` | Static site generator for Cloudflare Pages: product pages, cart, tracking, support, policies, sitemap. |

## Order flow (Phase 3)

1. The browser cart holds SKUs and quantities only. `POST /api/checkout` recomputes every price
   from the database, applies a bundle tier only if it keeps both margin floors, checks stock,
   freight data, the order-size cap and the cash queue, then opens a Stripe Checkout session.
2. `POST /webhooks/stripe` verifies the signature, stores the event once, answers 200, then
   processes it: the order becomes `paid` with the customer's address and promised date.
3. Routing re-checks the order (target market, address, landed cost not up more than 10%,
   COGS cap, one warehouse and method), then `guard()` applies the cash gate and records the
   supplier payment before `createOrderV2` pays CJ from the CJ balance. No money: the order waits
   in `awaiting_funds`, strictly first in first out, and the 5-minute job retries it.
4. `POST /webhooks/cj` records CJ order numbers and tracking. Customers get tracking by email,
   and a delay notice with a refund offer 3 days before a promised date is at risk.
5. `POST /api/support` answers "where is my order?" automatically when the order number and
   email match, and sends anything about refunds, damage or disputes to Jake.

## Scheduled jobs

| Cron | Jobs |
|---|---|
| every 5 min | stale-variant sweeper, stale-supplier breaker, daily-loss breaker, approval expiry, webhook retry, fulfillment queue |
| every 15 min (:01, :16, :31, :46) | CJ cost and stock sync (40 products per run), Stripe fee ingestion, cash snapshot, P&L rollup for today and yesterday, tracking emails |
| daily 07:00 UTC | CJ freight quotes (cost and delivery time), dispute-rate breaker, delay notices |

## Run the tests

Needs Node 22 and a Postgres 16 server you can create databases on.

```sh
npm install
TEST_DATABASE_URL="postgresql://postgres@localhost:5432/postgres" npm test
npm run typecheck
```

## Set up (all free tiers)

1. **Database:** create a Neon project, then `DATABASE_URL=<neon url> npm run migrate`.
2. **CJ:** in CJ's dashboard, generate an API key.
   In CJ's API settings, set the webhook URL to `https://<worker>/webhooks/cj` and copy your
   OpenID (it signs CJ's webhooks).
3. **Stripe:** use a restricted key with read access to Balance and PaymentIntents and write
   access to Checkout Sessions and Refunds. Add a webhook endpoint at `https://<worker>/webhooks/stripe`
   for `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `checkout.session.expired`, `charge.refunded` and `charge.dispute.*`, and copy its signing secret.
   Turn on Stripe Tax if an accountant says you must collect sales tax.
4. **Telegram:** create a bot with @BotFather and get your chat id.
5. **Email:** a free Resend account with your store domain verified (for tracking and delay emails).
6. **Cloudflare Worker:** `npx wrangler kv namespace create CJ_TOKENS`, put the id and your store
   URL in `apps/worker/wrangler.toml`, then set each secret with `npx wrangler secret put NAME`:
   `DATABASE_URL`, `CJ_API_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `CJ_OPEN_ID`,
   `RESEND_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`. Then `npx wrangler deploy` from `apps/worker`.
7. **Storefront:** copy `apps/storefront/store.config.example.json` to `store.config.json` and
   fill it in (the build refuses placeholders), then
   `DATABASE_URL=<neon url> npm run build -w @ds/storefront` and
   `npx wrangler pages deploy apps/storefront/dist`. Rebuild after catalog changes; checkout
   re-checks stock and price, so a page that is a little stale can never sell at a loss.
   The policy pages are generated from your real settings but are a starting point: have them reviewed.

Everything starts switched off: `system_state` has trading, fulfillment and ads off, and all ad
caps are $0. Only Jake switches them on.

## Known gaps (to verify on first live call)

- CJ field names marked `VERIFY` in `apps/worker/src/cj/client.ts` (token expiry fields,
  `variants[].inventories[]`, auth error codes) come from CJ's docs but were not yet seen in a live response.
- The CJ wallet balance is entered by hand until a CJ wallet endpoint is confirmed; the cash gate
  stays safe because it subtracts every supplier payment made since the last snapshot.
- CJ `createOrderV2` (payType 2, pay from balance) and its webhook payloads are taken from
  CJ's docs; place one small test order by hand before switching fulfillment on.
- Cloudflare's free plan allows 10 ms of CPU per invocation. Waiting on CJ does not count,
  but if large CJ responses push parsing past that, lower `guardrails.sync_batch_size`.
