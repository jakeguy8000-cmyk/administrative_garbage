import { loadSystemState, runJob, type Db } from "@ds/core";
import { emailToken, safeEqual } from "../http/signature.js";
import type { Mailer } from "../mail.js";

export interface RecoveryConfig {
  storeName: string;
  /** Public Worker URL; unsubscribe links point at its /unsubscribe route. */
  apiUrl: string;
  unsubscribeSecret: string;
  /** Business postal address: US CAN-SPAM requires one in every promotional email. */
  postalAddress: string;
}

export async function unsubscribeUrl(cfg: RecoveryConfig, email: string): Promise<string> {
  const u = new URL("/unsubscribe", cfg.apiUrl);
  u.searchParams.set("e", email);
  u.searchParams.set("t", await emailToken(email, cfg.unsubscribeSecret));
  return u.toString();
}

/**
 * One reminder per abandoned checkout, only to customers who ticked Stripe's marketing opt-in,
 * at most one per address per 7 days, never to an address that unsubscribed, and never while the
 * store is closed. No discount is offered: recovery must not cut into the margin lock.
 */
export async function sendCartRecoveries(db: Db, mailer: Mailer, cfg: RecoveryConfig): Promise<Record<string, number>> {
  return runJob(db, "cart_recovery", async () => {
    const out = { sent: 0, skipped: 0, failed: 0 };
    const state = await loadSystemState(db);
    if (!state.tradingEnabled) return out;
    const { rows } = await db.query<{ stripe_session_id: string; email: string; recovery_url: string; order_id: string | null; title: string | null }>(
      `select r.stripe_session_id, r.email, r.recovery_url, r.order_id,
              (select p.title from order_items oi join product_variants v on v.id = oi.variant_id join products p on p.id = v.product_id
                where oi.order_id = r.order_id order by oi.unit_price_cents desc limit 1) title
         from cart_recoveries r
        where r.sent_at is null and r.skipped_reason is null and r.created_at > now() - interval '7 days'
        order by r.created_at limit 25`,
    );
    for (const r of rows) {
      const skip = async (why: string) => {
        await db.query("update cart_recoveries set skipped_reason = $2 where stripe_session_id = $1", [r.stripe_session_id, why]);
        out.skipped++;
      };
      if ((await db.query("select 1 from email_optouts where email = $1", [r.email])).rowCount) { await skip("unsubscribed"); continue; }
      if ((await db.query("select 1 from orders where lower(customer_email) = $1 and paid_at > now() - interval '2 days'", [r.email])).rowCount) { await skip("customer bought since"); continue; }
      if ((await db.query("select 1 from cart_recoveries where email = $1 and sent_at > now() - interval '7 days'", [r.email])).rowCount) { await skip("reminded this week"); continue; }
      // Claim the row first so two runs can never both send it.
      const claim = await db.query("update cart_recoveries set sent_at = now() where stripe_session_id = $1 and sent_at is null", [r.stripe_session_id]);
      if (!claim.rowCount) continue;
      const unsub = await unsubscribeUrl(cfg, r.email);
      try {
        await mailer.send({
          to: r.email,
          subject: r.title ? `You left ${r.title} in your cart` : "You left something in your cart",
          text:
            `Your cart at ${cfg.storeName} is saved. Pick up where you left off:\n${r.recovery_url}\n\n` +
            `This link works for 30 days. Shipping is free, and you can return it within 30 days.\n\n` +
            `You get this because you agreed to emails from ${cfg.storeName} at checkout.\n` +
            `Unsubscribe: ${unsub}\n${cfg.postalAddress}\n`,
          headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
        });
        out.sent++;
      } catch (err) {
        await db.query("update cart_recoveries set sent_at = null where stripe_session_id = $1", [r.stripe_session_id]);
        out.failed++;
        console.error("cart recovery email failed", err);
      }
    }
    return out;
  });
}

/** Records an opt-out if the link's token matches. Safe to call twice. */
export async function unsubscribe(db: Db, email: string, token: string, secret: string): Promise<boolean> {
  const e = email.trim().toLowerCase();
  if (!e || !secret || !safeEqual(token, await emailToken(e, secret))) return false;
  await db.query("insert into email_optouts (email) values ($1) on conflict do nothing", [e]);
  return true;
}
