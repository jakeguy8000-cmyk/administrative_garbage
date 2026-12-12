import { raiseAlert, silentNotifier, type Db, type Notifier } from "@ds/core";
import type { Mailer } from "../mail.js";

export const orderCode = (id: string) => id.replace(/-/g, "").slice(0, 10).toUpperCase();

/** Sends an email once per order and kind. Returns false if it was already sent. */
async function sendOnce(db: Db, mailer: Mailer, orderId: string, kind: string, to: string, subject: string, text: string): Promise<boolean> {
  const claim = await db.query(
    "insert into customer_emails (order_id, kind, to_email) values ($1, $2, $3) on conflict (order_id, kind) do nothing",
    [orderId, kind, to],
  );
  if (!claim.rowCount) return false;
  try {
    const id = await mailer.send({ to, subject, text });
    await db.query("update customer_emails set provider_id = $3 where order_id = $1 and kind = $2", [orderId, kind, id]);
    return true;
  } catch (err) {
    await db.query("delete from customer_emails where order_id = $1 and kind = $2", [orderId, kind]); // retry next run
    throw err;
  }
}

/** Emails tracking to customers once it arrives from CJ. */
export async function sendTrackingEmails(db: Db, mailer: Mailer, storeUrl: string): Promise<number> {
  const { rows } = await db.query<{ id: string; customer_email: string; tracking_number: string; carrier: string | null; promised_by: string }>(
    `select id, customer_email, tracking_number, carrier, promised_by::text from orders
      where tracking_number is not null and tracking_emailed_at is null and customer_email is not null
        and status in ('shipped', 'placed') limit 50`,
  );
  let sent = 0;
  for (const o of rows) {
    const code = orderCode(o.id);
    let ok: boolean;
    try {
      ok = await sendOnce(db, mailer, o.id, "tracking", o.customer_email, `Your order ${code} has shipped`,
        `Good news: your order ${code} is on its way.\n\n` +
          `Tracking number: ${o.tracking_number}${o.carrier ? ` (${o.carrier})` : ""}\n` +
          `Expected by: ${o.promised_by}\n\n` +
          `Check its status any time: ${storeUrl.replace(/\/$/, "")}/track/\n`);
    } catch (err) {
      console.error(`tracking email for ${code} failed; retrying next run`, err);
      continue; // one bad send must not block the other customers
    }
    await db.query("update orders set tracking_emailed_at = now() where id = $1", [o.id]);
    if (ok) sent++;
  }
  return sent;
}

/**
 * Delay notices (CLAUDE.md section 8, FTC Mail Order Rule): when an order has not shipped
 * 3 days before its promised date, or is past it and not delivered, tell the customer and
 * offer a full refund. Jake is alerted for each one.
 */
export async function sendDelayNotices(db: Db, mailer: Mailer, storeUrl: string, notifier: Notifier = silentNotifier): Promise<number> {
  const { rows } = await db.query<{ id: string; customer_email: string; promised_by: string }>(
    `select o.id, o.customer_email, o.promised_by::text from orders o, guardrails g
      where o.customer_email is not null and o.delay_notice_sent_at is null and o.delivered_at is null
        and o.promised_by is not null
        and ((o.status in ('paid', 'awaiting_funds', 'held', 'placed')
              and o.promised_by - 3 <= (now() at time zone g.store_timezone)::date)
          or (o.status = 'shipped' and o.promised_by < (now() at time zone g.store_timezone)::date))
      limit 50`,
  );
  let sent = 0;
  for (const o of rows) {
    const code = orderCode(o.id);
    let ok: boolean;
    try {
      ok = await sendOnce(db, mailer, o.id, "delay_notice", o.customer_email, `An update on your order ${code}`,
        `We're sorry: your order ${code} may arrive after ${o.promised_by}, the date we promised.\n\n` +
          `You can choose to wait, or cancel for a full refund. To cancel, reply to this email or use ` +
          `${storeUrl.replace(/\/$/, "")}/support/ with your order number.\n`);
    } catch (err) {
      // A delay notice is a legal duty: tell Jake now so he can send it by hand if email stays down.
      await raiseAlert(db, { severity: "critical", kind: "delay_notice_failed", message: `Delay notice for order ${code} could not be emailed: ${String(err)}`, orderId: o.id }, notifier);
      continue;
    }
    await db.query("update orders set delay_notice_sent_at = now() where id = $1", [o.id]);
    if (ok) {
      sent++;
      await raiseAlert(db, { severity: "warning", kind: "delay_notice_sent", message: `Order ${code} is at risk of arriving late; customer notified`, orderId: o.id }, notifier);
    }
  }
  return sent;
}
