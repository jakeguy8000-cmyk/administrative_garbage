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
import { dashboardSummary } from "./control/dashboard.js";
import { sendPendingApprovals, telegramApi } from "./control/telegram.js";
import { evaluateAds, runMarketingDaily } from "./jobs/marketing.js";
import { sendCartRecoveries, type RecoveryConfig } from "./jobs/recovery.js";
import { publishApproved, scoreCandidates } from "./jobs/scoring.js";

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
  /** Phase 4 */
  WORKER_URL?: string;
  STORE_NAME?: string;
  POSTAL_ADDRESS?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  ADMIN_PASSWORD?: string;
  UNSUBSCRIBE_SECRET?: string;
}

function telegramFor(env: Env) {
  return env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID ? telegramApi(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID) : null;
}

/** Cart recovery needs every piece of a lawful promotional email; without them it stays off. */
function recoveryFor(env: Env): RecoveryConfig | null {
  const parts = [env.WORKER_URL, env.STORE_NAME, env.POSTAL_ADDRESS, env.UNSUBSCRIBE_SECRET];
  if (parts.some((v) => !v || v.includes("REPLACE"))) return null;
  return { storeName: env.STORE_NAME!, apiUrl: env.WORKER_URL!, postalAddress: env.POSTAL_ADDRESS!, unsubscribeSecret: env.UNSUBSCRIBE_SECRET! };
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
      {
        const tg = telegramFor(env);
        if (tg) await sendPendingApprovals(db, tg);
        const rc = recoveryFor(env);
        if (rc) await sendCartRecoveries(db, mailer, rc);
      }
      break;
    case CRONS.every15:
      await syncSupplierBatch(db, cj, notifier);
      await ingestFees(db, stripe, notifier);
      await takeCashSnapshot(db, stripe);
      await rollupRecent(db);
      await sendTrackingEmails(db, mailer, env.STORE_URL);
      await scoreCandidates(db, notifier);
      await publishApproved(db, notifier);
      // No ad platform is connected yet: decisions are logged and kills alert Jake to act by hand.
      await evaluateAds(db, null, notifier);
      break;
    case CRONS.daily:
      await syncFreight(db, cj, { toCountry: env.TARGET_COUNTRY ?? "US", notifier });
      await checkDisputeRate(db, g, notifier);
      await sendDelayNotices(db, mailer, env.STORE_URL, notifier);
      await runMarketingDaily(db, notifier);
      {
        const tg = telegramFor(env);
        if (tg) await tg.sendMessage(`Daily summary\n${await dashboardSummary(db)}`);
      }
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
        telegram: (() => {
          const api = telegramFor(env);
          return api && env.TELEGRAM_WEBHOOK_SECRET ? { api, cfg: { chatId: env.TELEGRAM_CHAT_ID!, webhookSecret: env.TELEGRAM_WEBHOOK_SECRET } } : null;
        })(),
        adminPassword: env.ADMIN_PASSWORD,
        unsubscribeSecret: env.UNSUBSCRIBE_SECRET,
        applyDeps: { ads: null, stripe: new StripeClient(env.STRIPE_SECRET_KEY) },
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
