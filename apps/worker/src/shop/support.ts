import { raiseAlert, silentNotifier, type Db, type Notifier } from "@ds/core";
import type { Mailer } from "../mail.js";
import { orderCode } from "./notices.js";

export interface OrderStatusView {
  code: string;
  status: string;
  message: string;
  promisedBy: string | null;
  trackingNumber: string | null;
  carrier: string | null;
}

const STATUS_TEXT: Record<string, string> = {
  paid: "We have your order and are preparing it.",
  awaiting_funds: "We have your order and are preparing it.",
  held: "We are checking a detail on your order. We will email you if we need anything.",
  placing: "We have your order and are preparing it.",
  placed: "Your order is being packed by our warehouse.",
  shipped: "Your order is on its way.",
  delivered: "Your order was delivered.",
  refunded: "Your order was refunded.",
  partially_refunded: "Part of your order was refunded.",
  cancelled: "This order was cancelled.",
  failed: "We could not process this order. Please contact us.",
};

/** "Where is my order?" self-service: needs the order code and the email it was placed with. */
export async function lookupOrder(db: Db, code: string, email: string): Promise<OrderStatusView | null> {
  const clean = code.trim().toUpperCase().replace(/[^0-9A-F]/g, "");
  if (clean.length !== 10 || !email.trim()) return null;
  const { rows } = await db.query<{ id: string; status: string; promised_by: string | null; tracking_number: string | null; carrier: string | null }>(
    `select id, status, promised_by::text, tracking_number, carrier from orders
      where upper(substr(replace(id::text, '-', ''), 1, 10)) = $1 and lower(customer_email) = lower($2)
        and status <> 'pending_payment'`,
    [clean, email.trim()],
  );
  const o = rows[0];
  if (!o) return null;
  return {
    code: orderCode(o.id),
    status: o.status,
    message: STATUS_TEXT[o.status] ?? "We have your order.",
    promisedBy: o.promised_by,
    trackingNumber: o.tracking_number,
    carrier: o.carrier,
  };
}

const ESCALATE = /\b(refund|money back|damaged|broken|defective|wrong item|missing|chargeback|dispute|lawyer|attorney|legal|bbb|scam|fraud|report|cancel)\b/i;
const WISMO = /\b(where|track|tracking|shipped|ship|arrive|arrival|delivery|deliver|status|late|when)\b/i;

export type SupportOutcome = "auto_resolved" | "human_queue";

/**
 * Support routing (CLAUDE.md section 9): a "where is my order?" message with a matching
 * order gets an automatic status reply; anything mentioning money, damage, disputes or
 * legal action goes to Jake. Keyword rules, no paid AI, by design at $0.
 */
export async function handleSupportMessage(
  db: Db,
  mailer: Mailer,
  msg: { email: string; orderCode?: string; text: string },
  notifier: Notifier = silentNotifier,
): Promise<SupportOutcome> {
  const text = msg.text.slice(0, 4000);
  const view = msg.orderCode ? await lookupOrder(db, msg.orderCode, msg.email) : null;
  const orderId = view
    ? (await db.query<{ id: string }>("select id from orders where upper(substr(replace(id::text, '-', ''), 1, 10)) = $1", [view.code])).rows[0]?.id ?? null
    : null;

  const escalate = ESCALATE.test(text);
  const wismo = !escalate && WISMO.test(text) && view !== null;
  const intent = escalate ? (/\b(chargeback|dispute)\b/i.test(text) ? "dispute" : /\brefund|money back|cancel\b/i.test(text) ? "refund_request" : "other") : wismo ? "wismo" : "other";

  const t = await db.query<{ id: string }>(
    "insert into support_tickets (order_id, customer_email, intent, status) values ($1, $2, $3, $4) returning id",
    [orderId, msg.email.trim(), intent, wismo ? "auto_resolved" : "human_queue"],
  );

  if (wismo && view) {
    const reply =
      `Order ${view.code}: ${view.message}\n` +
      (view.trackingNumber ? `Tracking: ${view.trackingNumber}${view.carrier ? ` (${view.carrier})` : ""}\n` : "") +
      (view.promisedBy ? `Expected by: ${view.promisedBy}\n` : "") +
      `\nIf anything is wrong, reply to this email and a person will help.`;
    try {
      await mailer.send({ to: msg.email.trim(), subject: `Your order ${view.code}`, text: reply });
      await db.query("update support_tickets set last_reply = $2 where id = $1", [t.rows[0]!.id, reply]);
      return "auto_resolved";
    } catch (err) {
      // The automatic reply did not go out, so a person has to answer instead.
      console.error("wismo auto-reply failed", err);
      await db.query("update support_tickets set status = 'human_queue' where id = $1", [t.rows[0]!.id]);
    }
  }

  await raiseAlert(db, {
    severity: escalate ? "warning" : "info",
    kind: `support_${intent}`,
    message: `Support message from ${msg.email.trim()}${view ? ` about order ${view.code}` : ""}: ${text.slice(0, 300)}`,
    orderId,
  }, notifier);
  return "human_queue";
}
