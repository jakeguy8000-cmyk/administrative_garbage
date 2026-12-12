/**
 * Cloudflare Worker entry point: scheduled jobs (loops 1-3, 5) and the HTTP API and
 * webhooks (loop 4). The storefront itself is static on Cloudflare Pages.
 */
import { Pool } from "@neondatabase/serverless";
import {
  checkDailyLoss,
  checkDisputeRate,
  checkStaleSuppliers,
  expireApprovals,
  loadGuardrails,
  PoolDb,
  silentNotifier,
  telegramNotifier,
  type Db,
  type Notifier,
} from "@ds/core";
import { CjClient, type CjTokens, type TokenStore } from "./cj/client.js";
import { StripeClient } from "./stripe/client.js";
import { syncFreight } from "./jobs/freightSync.js";
import { ingestFees, rollupRecent, takeCashSnapshot } from "./jobs/pnl.js";
import { sweepStaleVariants, syncSupplierBatch } from "./jobs/supplierSync.js";
import { handleRequest } from "./http/router.js";
import { resendMailer, type Mailer } from "./mail.js";
import { processFulfillmentQueue } from "./shop/fulfillment.js";
import { processInbox } from "./shop/inbox.js";
import { sendDelayNotices, sendTrackingEmails } from "./shop/notices.js";

export interface Env {
  DATABASE_URL: string;
  CJ_API_KEY: string;
  STRIPE_SECRET_KEY: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TARGET_COUNTRY?: string;
  CJ_TOKENS: KVNamespace;
  /** Phase 3 */
  STRIPE_WEBHOOK_SECRET: string;
  CJ_OPEN_ID: string;
  RESEND_API_KEY?: string;
  MAIL_FROM?: string;
  /** Public storefront URL, e.g. https://shop.example.com (also the only allowed CORS origin). */
  STORE_URL: string;
}

/** With no email key, customer emails are logged and skipped, and the jobs retry them later. */
const noMailer: Mailer = {
  async send(msg) {
    throw new Error(`email is not configured (would send "${msg.subject}" to a customer)`);
  },
};

function mailerFor(env: Env): Mailer {
  return env.RESEND_API_KEY && env.MAIL_FROM ? resendMailer(env.RESEND_API_KEY, env.MAIL_FROM) : noMailer;
}

function notifierFor(env: Env): Notifier {
  return env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID ? telegramNotifier(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID) : silentNotifier;
}

class KvTokenStore implements TokenStore {
  constructor(private readonly kv: KVNamespace) {}
  async get() {
    return this.kv.get<CjTokens>("cj_tokens", "json");
  }
  async put(t: CjTokens) {
    await this.kv.put("cj_tokens", JSON.stringify(t));
  }
}

/** Cron schedules (wrangler.toml). Cloudflare's free plan allows 5. */
export const CRONS = {
  every5: "*/5 * * * *",
  every15: "1-59/15 * * * *",
  daily: "0 7 * * *",
} as const;

export async function runSchedule(cron: string, db: Db, env: Env, notifier: Notifier): Promise<void> {
  const cj = new CjClient({ apiKey: env.CJ_API_KEY, tokens: new KvTokenStore(env.CJ_TOKENS) });
  const stripe = new StripeClient(env.STRIPE_SECRET_KEY);
  const g = await loadGuardrails(db);
  const mailer = mailerFor(env);

  switch (cron) {
    case CRONS.every5:
      await sweepStaleVariants(db);
      await checkStaleSuppliers(db, g, notifier);
      await checkDailyLoss(db, g, notifier);
      await expireApprovals(db);
      // Retry webhooks that failed, then route paid and waiting orders (strict FIFO, cash-gated).
      await processInbox(db, cj, notifier);
      await processFulfillmentQueue(db, cj, notifier);
      break;
    case CRONS.every15:
      await syncSupplierBatch(db, cj, notifier);
      await ingestFees(db, stripe, notifier);
      await takeCashSnapshot(db, stripe);
      await rollupRecent(db);
      await sendTrackingEmails(db, mailer, env.STORE_URL);
      break;
    case CRONS.daily:
      await syncFreight(db, cj, { toCountry: env.TARGET_COUNTRY ?? "US", notifier });
      await checkDisputeRate(db, g, notifier);
      await sendDelayNotices(db, mailer, env.STORE_URL, notifier);
      break;
    default:
      throw new Error(`no job is registered for cron "${cron}"`);
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const pool = new Pool({ connectionString: env.DATABASE_URL });
    const db = new PoolDb(pool);
    const pending: Promise<unknown>[] = [];
    try {
      return await handleRequest(req, {
        db,
        stripe: new StripeClient(env.STRIPE_SECRET_KEY),
        cj: new CjClient({ apiKey: env.CJ_API_KEY, tokens: new KvTokenStore(env.CJ_TOKENS) }),
        mailer: mailerFor(env),
        notifier: notifierFor(env),
        storeOrigin: new URL(env.STORE_URL).origin,
        storeUrl: env.STORE_URL,
        stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET,
        cjOpenId: env.CJ_OPEN_ID,
        waitUntil: (p) => pending.push(p.catch((e) => console.error("background job failed", e))),
      });
    } finally {
      // Close the pool only after background work (webhook processing) has finished.
      ctx.waitUntil(Promise.all(pending).finally(() => pool.end()));
    }
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const pool = new Pool({ connectionString: env.DATABASE_URL });
    try {
      await runSchedule(event.cron, new PoolDb(pool), env, notifierFor(env));
    } finally {
      ctx.waitUntil(pool.end());
    }
  },
};
