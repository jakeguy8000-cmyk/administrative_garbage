# Profit-first dropshipping system

Phase 2 (core engine): database, supplier sync worker, P&L calculator, and the guardrails
every money-moving action passes through. Business rules live in [CLAUDE.md](CLAUDE.md).

## Layout

| Path | What it is |
|---|---|
| `packages/pricing` | Pure price, margin, CPA and discount math. No I/O. Integer cents and basis points only. |
| `packages/core` | Database interface, migrations, guardrails loader, `guard()`, circuit breakers, approvals, alerts. |
| `packages/core/migrations` | `0001_init.sql` (Phase 1 schema), `0002_phase2.sql`. |
| `apps/worker` | Cloudflare Worker: CJ client, supplier sync, freight sync, Stripe fee and cash ingestion, P&L rollup. |

## Scheduled jobs

| Cron | Jobs |
|---|---|
| every 5 min | stale-variant sweeper, stale-supplier breaker, daily-loss breaker, approval expiry |
| every 15 min (:01, :16, :31, :46) | CJ cost and stock sync (40 products per run), Stripe fee ingestion, cash snapshot, P&L rollup for today and yesterday |
| daily 07:00 UTC | CJ freight quotes (cost and delivery time), dispute-rate breaker |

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
3. **Stripe:** use a restricted key with read access to Balance and PaymentIntents.
4. **Telegram:** create a bot with @BotFather and get your chat id.
5. **Cloudflare:** `npx wrangler kv namespace create CJ_TOKENS`, put the id in `apps/worker/wrangler.toml`, then set each secret:
   `npx wrangler secret put DATABASE_URL` (and `CJ_API_KEY`, `STRIPE_SECRET_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`), then `npx wrangler deploy` from `apps/worker`.

Everything starts switched off: `system_state` has trading, fulfillment and ads off, and all ad
caps are $0. Only Jake switches them on.

## Known gaps (to verify on first live call)

- CJ field names marked `VERIFY` in `apps/worker/src/cj/client.ts` (token expiry fields,
  `variants[].inventories[]`, auth error codes) come from CJ's docs but were not yet seen in a live response.
- The CJ wallet balance is entered by hand until a CJ wallet endpoint is confirmed; the cash gate
  stays safe because it subtracts every supplier payment made since the last snapshot.
- Cloudflare's free plan allows 10 ms of CPU per invocation. Waiting on CJ does not count,
  but if large CJ responses push parsing past that, lower `guardrails.sync_batch_size`.
