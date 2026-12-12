/**
 * Cloudflare Worker entry point: scheduled jobs only in Phase 2.
 * Webhooks and the storefront API arrive in Phase 3.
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

export interface Env {
  DATABASE_URL: string;
  CJ_API_KEY: string;
  STRIPE_SECRET_KEY: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TARGET_COUNTRY?: string;
  CJ_TOKENS: KVNamespace;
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

  switch (cron) {
    case CRONS.every5:
      await sweepStaleVariants(db);
      await checkStaleSuppliers(db, g, notifier);
      await checkDailyLoss(db, g, notifier);
      await expireApprovals(db);
      break;
    case CRONS.every15:
      await syncSupplierBatch(db, cj, notifier);
      await ingestFees(db, stripe, notifier);
      await takeCashSnapshot(db, stripe);
      await rollupRecent(db);
      break;
    case CRONS.daily:
      await syncFreight(db, cj, { toCountry: env.TARGET_COUNTRY ?? "US", notifier });
      await checkDisputeRate(db, g, notifier);
      break;
    default:
      throw new Error(`no job is registered for cron "${cron}"`);
  }
}

export default {
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const pool = new Pool({ connectionString: env.DATABASE_URL });
    const notifier =
      env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID
        ? telegramNotifier(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID)
        : silentNotifier;
    try {
      await runSchedule(event.cron, new PoolDb(pool), env, notifier);
    } finally {
      ctx.waitUntil(pool.end());
    }
  },
};
