import { int, loadGuardrails, loadSystemState, raiseAlert, silentNotifier, type Db, type Notifier } from "@ds/core";
import { verifyStripeSignature } from "../http/signature.js";

export interface StoredEvent {
  provider: string;
  event_id: string;
  event_type: string;
  payload: any;
}

/** Verifies and stores a Stripe event. Returns null when the signature is bad. */
export async function receiveStripeEvent(
  db: Db,
  rawBody: string,
  signature: string | null,
  secret: string,
  nowSec?: number,
): Promise<{ isNew: boolean; event: StoredEvent } | null> {
  if (!(await verifyStripeSignature(rawBody, signature, secret, nowSec))) return null;
  const evt = JSON.parse(rawBody);
  const ins = await db.query(
    `insert into webhook_events (provider, event_id, event_type, payload) values ('stripe', $1, $2, $3)
     on conflict (provider, event_id) do nothing`,
    [evt.id, evt.type, rawBody],
  );
  return { isNew: (ins.rowCount ?? 0) > 0, event: { provider: "stripe", event_id: evt.id, event_type: evt.type, payload: evt } };
}

/** Applies one Stripe event to our records. Safe to replay. Returns an order id to route, if any. */
export async function applyStripeEvent(db: Db, evt: any, notifier: Notifier = silentNotifier): Promise<string | null> {
  const obj = evt?.data?.object ?? {};
  switch (evt.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      return onSessionPaid(db, obj, notifier);
    case "checkout.session.expired":
      await onSessionExpired(db, obj);
      return null;
    case "charge.refunded":
      await onRefund(db, obj);
      return null;
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed":
      await onDispute(db, obj, evt.type === "charge.dispute.created", notifier);
      return null;
    default:
      return null;
  }
}

/**
 * An unpaid session expired. The order is cancelled with a marker so a recovered session can
 * still complete it. A recovery email is queued only if the customer opted in at checkout.
 */
async function onSessionExpired(db: Db, s: any): Promise<void> {
  const orderId = s.client_reference_id ?? s.metadata?.order_id ?? null;
  await db.query(
    "update orders set status = 'cancelled', hold_reason = 'checkout expired', updated_at = now() where id = $1 and status = 'pending_payment'",
    [orderId],
  );
  const email: string | undefined = s.customer_details?.email ?? undefined;
  const url: string | undefined = s.after_expiration?.recovery?.url ?? undefined;
  if (!email || !url || s.consent?.promotions !== "opt_in" || !s.id) return;
  await db.query(
    `insert into cart_recoveries (stripe_session_id, order_id, email, recovery_url)
     select $1, (select id from orders where id::text = $2), $3, $4 on conflict (stripe_session_id) do nothing`,
    [s.id, orderId ?? "", email.trim().toLowerCase(), url],
  );
}

async function onSessionPaid(db: Db, s: any, notifier: Notifier): Promise<string | null> {
  if (s.payment_status !== "paid") return null;
  let orderId: string | undefined = s.client_reference_id ?? s.metadata?.order_id;
  // A recovered session is a copy of an expired one: find the original order through it, and
  // reopen it only if it was cancelled by expiry (never one we cancelled for another reason).
  if (s.recovered_from) {
    const orig = (await db.query<{ id: string }>(
      `update orders set status = 'pending_payment', hold_reason = null, recovered_from_session = $1,
              stripe_checkout_session_id = $2, updated_at = now()
        where stripe_checkout_session_id = $1 and status = 'cancelled' and hold_reason = 'checkout expired'
        returning id`,
      [s.recovered_from, s.id],
    )).rows[0];
    if (orig) orderId = orig.id;
  }
  if (!orderId) return null;
  const g = await loadGuardrails(db);
  // The shipping block moved between API versions; accept both shapes.
  const ship = s.collected_information?.shipping_details ?? s.shipping_details ?? null;
  const a = ship?.address ?? null;
  const td = s.total_details ?? {};
  const r = await db.query<{ subtotal_cents: string }>(
    `update orders set
        status = 'paid', paid_at = now(),
        stripe_payment_intent_id = $2,
        customer_email = coalesce($3, customer_email),
        customer_name = $4, customer_phone = $5,
        shipping_address = $6, ship_country = coalesce($7, ship_country),
        total_cents = $8, tax_cents = $9, discount_cents = $10, shipping_charged_cents = $11,
        promised_by = (now() at time zone $12::text)::date + $13::int,
        updated_at = now()
      where id = $1 and status = 'pending_payment'
      returning subtotal_cents`,
    [
      orderId,
      typeof s.payment_intent === "string" ? s.payment_intent : s.payment_intent?.id ?? null,
      s.customer_details?.email ?? null,
      ship?.name ?? s.customer_details?.name ?? null,
      s.customer_details?.phone ?? null,
      a ? JSON.stringify(a) : null,
      a?.country ?? null,
      int(s.amount_total ?? 0),
      int(td.amount_tax ?? 0),
      int(td.amount_discount ?? 0),
      int(td.amount_shipping ?? 0),
      g.storeTimezone,
      g.promiseShipDays,
    ],
  );
  const row = r.rows[0];
  if (!row) {
    // Either a replay (the order already has this payment) or money with no open order to fill.
    const pi = typeof s.payment_intent === "string" ? s.payment_intent : s.payment_intent?.id ?? null;
    const known = await db.query("select 1 from orders where stripe_payment_intent_id = $1", [pi]);
    if (!known.rowCount) {
      await raiseAlert(db, { severity: "critical", kind: "payment_without_order", message: `Stripe session ${s.id} was paid but matches no open order: refund it or rebuild the order by hand` }, notifier);
    }
    return null;
  }
  // Stripe should charge exactly what we priced. Anything less is held for review.
  const expected = int(row.subtotal_cents);
  const charged = int(s.amount_total ?? 0) - int(td.amount_tax ?? 0) - int(td.amount_shipping ?? 0);
  if (charged < expected) {
    await db.query("update orders set status = 'held', hold_reason = $2 where id = $1", [orderId, `charged $${(charged / 100).toFixed(2)}, expected $${(expected / 100).toFixed(2)}`]);
    await raiseAlert(db, { severity: "warning", kind: "order_held", message: `Order ${orderId.slice(0, 8)} paid less than priced`, orderId }, notifier);
    return null;
  }
  if (s.recovered_from) {
    // A recovery link can be used up to 30 days later, after checkout's own checks ran.
    const state = await loadSystemState(db);
    if (!state.tradingEnabled) {
      await db.query("update orders set status = 'held', hold_reason = 'paid through a recovery link while trading was off' where id = $1", [orderId]);
      await raiseAlert(db, { severity: "warning", kind: "order_held", message: `Order ${orderId.slice(0, 8)} paid through a cart-recovery link while trading is off: refund or release it`, orderId }, notifier);
      return null;
    }
  }
  return orderId;
}

async function onRefund(db: Db, charge: any): Promise<void> {
  const pi = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;
  if (!pi) return;
  const o = (await db.query<{ id: string; total_cents: string }>("select id, total_cents from orders where stripe_payment_intent_id = $1", [pi])).rows[0];
  if (!o) return;
  for (const rf of charge.refunds?.data ?? []) {
    if (rf.status && rf.status !== "succeeded") continue;
    await db.query(
      `insert into refunds (order_id, stripe_refund_id, amount_cents, reason, created_at)
       values ($1, $2, $3, $4, to_timestamp($5)) on conflict (stripe_refund_id) do nothing`,
      [o.id, rf.id, int(rf.amount), rf.reason ?? "unspecified", rf.created ?? Math.floor(Date.now() / 1000)],
    );
  }
  const refunded = int(charge.amount_refunded ?? 0);
  await db.query(
    `update orders set refunded_cents = $2,
            status = case when $2 >= total_cents then 'refunded'::order_status
                          when $2 > 0 then 'partially_refunded'::order_status else status end,
            updated_at = now()
      where id = $1`,
    [o.id, refunded],
  );
}

async function onDispute(db: Db, d: any, isNew: boolean, notifier: Notifier): Promise<void> {
  const pi = typeof d.payment_intent === "string" ? d.payment_intent : d.payment_intent?.id;
  const o = pi ? (await db.query<{ id: string }>("select id from orders where stripe_payment_intent_id = $1", [pi])).rows[0] : undefined;
  const fee = (d.balance_transactions ?? []).reduce((s: number, bt: any) => s + Math.max(0, int(bt.fee ?? 0)), 0);
  const due = d.evidence_details?.due_by ?? null;
  await db.query(
    `insert into disputes (order_id, stripe_dispute_id, amount_cents, fee_cents, reason, status, evidence_due_by)
     values ($1, $2, $3, $4, $5, $6, to_timestamp($7))
     on conflict (stripe_dispute_id) do update set status = excluded.status, fee_cents = greatest(disputes.fee_cents, excluded.fee_cents),
                                                   evidence_due_by = excluded.evidence_due_by`,
    [o?.id ?? null, d.id, int(d.amount ?? 0), fee, d.reason ?? null, d.status ?? "unknown", due],
  );
  if (o) {
    const lost = d.status === "won" ? fee : int(d.amount ?? 0) + fee;
    await db.query("update orders set chargeback_cents = $2, updated_at = now() where id = $1", [o.id, lost]);
  }
  if (isNew) {
    await raiseAlert(db, {
      severity: "critical",
      kind: "dispute_opened",
      message: `Chargeback of $${(int(d.amount ?? 0) / 100).toFixed(2)} (${d.reason ?? "no reason"})` +
        (due ? `. Evidence due ${new Date(due * 1000).toISOString().slice(0, 10)}` : ""),
      orderId: o?.id ?? null,
    }, notifier);
  }
}
