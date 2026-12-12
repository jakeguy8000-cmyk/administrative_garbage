import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@ds/core";
import type { CjOrderInput, CjOrderResult } from "../src/cj/client.js";
import { handleRequest, type RouterDeps } from "../src/http/router.js";
import { signCjPayload, signStripePayload } from "../src/http/signature.js";
import { MemoryMailer, type Mailer } from "../src/mail.js";
import { startCheckout } from "../src/shop/checkout.js";
import { processFulfillmentQueue, routeOrder } from "../src/shop/fulfillment.js";
import { orderCode, sendDelayNotices, sendTrackingEmails } from "../src/shop/notices.js";
import { handleSupportMessage } from "../src/shop/support.js";
import type { CheckoutSessionInput } from "../src/stripe/client.js";
import { seedCatalog, setSwitches, useTestDb } from "../../../packages/core/test/helpers.js";

const t = useTestDb();
const STORE = "https://shop.test";
const WH_SECRET = "whsec_test";
const OPEN_ID = "open-id-test";
// Landed $16.00, list $49.99: 68% gross. Both bundle tiers clear the 60% floor.
const SKU = { sku: "LAMP-1", vid: "V1", costCents: 1200, shipCents: 400, priceCents: 4999 };

let sessionSeq = 0;
class FakeStripe {
  sessions: CheckoutSessionInput[] = [];
  async createCheckoutSession(input: CheckoutSessionInput) {
    this.sessions.push(input);
    return { id: `cs_test_${++sessionSeq}`, url: `https://checkout.stripe.test/${this.sessions.length}` };
  }
}

class FakeCj {
  orders: CjOrderInput[] = [];
  fail = false;
  async createOrder(input: CjOrderInput): Promise<CjOrderResult> {
    if (this.fail) throw new Error("CJ is down");
    this.orders.push(input);
    const product = 1200 * input.products.reduce((s, p) => s + p.quantity, 0);
    return { cjOrderId: `CJ${this.orders.length}`, productAmountCents: product, postageAmountCents: 400, orderAmountCents: product + 400, orderStatus: "UNPAID" };
  }
}

async function wallet(db: Db, cents: number) {
  await db.query(
    "insert into cash_snapshots (stripe_available_cents, stripe_pending_cents, supplier_wallet_cents, taken_at) values (0, 0, $1, now())",
    [cents],
  );
}

async function freshCatalog(db: Db) {
  await db.query("truncate order_items, orders, refunds, disputes, spend_ledger, alerts, cash_snapshots, webhook_events, customer_emails, support_tickets, waitlist cascade");
  await db.query("delete from product_variants");
  await db.query("delete from products");
  await seedCatalog(db, [SKU]);
  await db.query("update product_variants set ship_days_max = 9, freight_checked_at = now(), freight_method = 'CJPacket'");
  await setSwitches(db, { trading: true, fulfillment: false });
}

function completedEvent(orderId: string, amount: number, id = `evt_${orderId}`) {
  return JSON.stringify({
    id,
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_1",
        client_reference_id: orderId,
        payment_status: "paid",
        payment_intent: `pi_${orderId.slice(0, 8)}`,
        amount_total: amount,
        total_details: { amount_tax: 0, amount_shipping: 0, amount_discount: 0 },
        customer_details: { email: "buyer@example.com", name: "Pat Buyer", phone: "+15555550100" },
        collected_information: {
          shipping_details: {
            name: "Pat Buyer",
            address: { line1: "1 Main St", line2: null, city: "Austin", state: "TX", postal_code: "78701", country: "US" },
          },
        },
      },
    },
  });
}

function deps(db: Db, over: Partial<RouterDeps> = {}): RouterDeps & { jobs: Promise<unknown>[] } {
  const jobs: Promise<unknown>[] = [];
  return {
    db,
    stripe: new FakeStripe(),
    cj: new FakeCj(),
    mailer: new MemoryMailer(),
    storeOrigin: STORE,
    storeUrl: STORE,
    stripeWebhookSecret: WH_SECRET,
    cjOpenId: OPEN_ID,
    waitUntil: (p) => jobs.push(p),
    jobs,
    ...over,
  };
}

async function postStripe(d: RouterDeps & { jobs: Promise<unknown>[] }, body: string, sig?: string) {
  const header = sig ?? (await signStripePayload(body, WH_SECRET, Math.floor(Date.now() / 1000)));
  const res = await handleRequest(new Request("https://api.test/webhooks/stripe", { method: "POST", body, headers: { "stripe-signature": header } }), d);
  await Promise.all(d.jobs);
  return res;
}

async function paidOrder(db: Db, qty = 1, cj = new FakeCj()) {
  const stripe = new FakeStripe();
  const r = await startCheckout(db, stripe, { items: [{ sku: SKU.sku, qty }] }, { storeUrl: STORE });
  if (r.status !== "ok") throw new Error(`checkout failed: ${JSON.stringify(r)}`);
  const d = deps(db, { cj });
  const res = await postStripe(d, completedEvent(r.orderId, r.totalCents));
  expect(res.status).toBe(200);
  const err = (await db.query("select last_error from webhook_events where last_error is not null")).rows[0];
  if (err) throw new Error(`webhook failed: ${err.last_error}`);
  return r.orderId;
}

const status = async (db: Db, id: string) => (await db.query<{ status: string }>("select status from orders where id = $1", [id])).rows[0]!.status;

describe("checkout", () => {
  beforeEach(() => freshCatalog(t.db()));

  it("is closed while trading is switched off", async () => {
    await setSwitches(t.db(), { trading: false });
    const r = await startCheckout(t.db(), new FakeStripe(), { items: [{ sku: SKU.sku, qty: 1 }] }, { storeUrl: STORE });
    expect(r).toMatchObject({ status: "closed", reason: "trading_off" });
  });

  it("prices from the database and applies the bundle tier", async () => {
    const stripe = new FakeStripe();
    const r = await startCheckout(t.db(), stripe, { items: [{ sku: SKU.sku, qty: 1 }, { sku: SKU.sku, qty: 1 }] }, { storeUrl: STORE });
    expect(r.status).toBe("ok");
    const line = stripe.sessions[0]!.lines[0]!;
    expect(line.quantity).toBe(2); // merged
    expect(line.unitAmountCents).toBe(4999 - 500); // 10% off, rounded up in our favour
    expect(stripe.sessions[0]!.allowedCountries).toEqual(["US"]);
    expect(stripe.sessions[0]!.successUrl).toMatch(/^https:\/\/shop\.test\/thanks\/\?order=/);
    if (r.status === "ok") expect(await status(t.db(), r.orderId)).toBe("pending_payment");
  });

  it("refuses unknown items, oversize quantities and unready items", async () => {
    const s = new FakeStripe();
    expect(await startCheckout(t.db(), s, { items: [{ sku: "NOPE", qty: 1 }] }, { storeUrl: STORE })).toMatchObject({ status: "invalid", reason: "unavailable" });
    expect(await startCheckout(t.db(), s, { items: [{ sku: SKU.sku, qty: 11 }] }, { storeUrl: STORE })).toMatchObject({ reason: "too_many_units" });
    expect(await startCheckout(t.db(), s, { items: [{ sku: SKU.sku, qty: 0 }] }, { storeUrl: STORE })).toMatchObject({ reason: "bad_item" });
    await t.db().query("update product_variants set freight_checked_at = null");
    expect(await startCheckout(t.db(), s, { items: [{ sku: SKU.sku, qty: 1 }] }, { storeUrl: STORE })).toMatchObject({ reason: "unavailable" });
    expect(s.sessions).toHaveLength(0);
  });

  it("closes when the cash queue would break the delivery promise", async () => {
    const id = await paidOrder(t.db()); // no wallet snapshot: waits for funds
    expect(await status(t.db(), id)).toBe("awaiting_funds");
    await t.db().query("update orders set paid_at = now() - interval '4 days' where id = $1", [id]);
    const r = await startCheckout(t.db(), new FakeStripe(), { items: [{ sku: SKU.sku, qty: 1 }] }, { storeUrl: STORE });
    expect(r).toMatchObject({ status: "closed", reason: "queue_full" }); // 4 + 2 handling + 9 transit > 14
  });
});

describe("Stripe webhook to CJ order", () => {
  beforeEach(() => freshCatalog(t.db()));

  it("rejects a bad signature and stores nothing", async () => {
    const d = deps(t.db());
    const res = await postStripe(d, completedEvent("00000000-0000-0000-0000-000000000000", 100), "t=1,v1=deadbeef");
    expect(res.status).toBe(400);
    expect((await t.db().query("select 1 from webhook_events")).rowCount).toBe(0);
  });

  it("waits for funds when the cash gate is closed, then places once funded", async () => {
    const cj = new FakeCj();
    const id = await paidOrder(t.db(), 1, cj);
    expect(await status(t.db(), id)).toBe("awaiting_funds");
    expect(cj.orders).toHaveLength(0);

    await setSwitches(t.db(), { fulfillment: true });
    await wallet(t.db(), 5000);
    const counts = await processFulfillmentQueue(t.db(), cj);
    expect(counts.placed).toBe(1);
    expect(await status(t.db(), id)).toBe("placed");
    expect(cj.orders[0]).toMatchObject({
      orderNumber: id,
      logisticName: "CJPacket",
      products: [{ vid: "V1", quantity: 1 }],
      shipping: { countryCode: "US", city: "Austin", address: "1 Main St", province: "TX", zip: "78701", name: "Pat Buyer" },
    });
    const o = (await t.db().query("select cogs_cents, shipping_cost_cents, supplier_order_id from orders where id = $1", [id])).rows[0];
    expect(o).toMatchObject({ cogs_cents: "1200", shipping_cost_cents: "400", supplier_order_id: "CJ1" });
    const ledger = await t.db().query("select amount_cents from spend_ledger where idempotency_key = $1", [`cj-order-${id}`]);
    expect(ledger.rows).toEqual([{ amount_cents: "1600" }]);
  });

  it("ignores a replayed webhook", async () => {
    await setSwitches(t.db(), { fulfillment: true });
    await wallet(t.db(), 5000);
    const cj = new FakeCj();
    const id = await paidOrder(t.db(), 1, cj);
    const d = deps(t.db(), { cj });
    const res = await postStripe(d, completedEvent(id, 4999));
    expect(res.status).toBe(200);
    expect(d.jobs).toHaveLength(0);
    expect(cj.orders).toHaveLength(1);
  });

  it("works the queue strictly oldest first", async () => {
    const cj = new FakeCj();
    const first = await paidOrder(t.db(), 1, cj);
    const second = await paidOrder(t.db(), 1, cj);
    await t.db().query("update orders set paid_at = now() - interval '1 hour' where id = $1", [first]);
    await setSwitches(t.db(), { fulfillment: true });
    await wallet(t.db(), 2000); // enough for one order only
    const counts = await processFulfillmentQueue(t.db(), cj);
    expect(counts).toMatchObject({ placed: 1, awaiting_funds: 1 });
    expect(await status(t.db(), first)).toBe("placed");
    expect(await status(t.db(), second)).toBe("awaiting_funds");
  });

  it("holds an order whose landed cost jumped more than 10%", async () => {
    const id = await paidOrder(t.db());
    await t.db().query("update product_variants set price_cents = 6999, floor_price_cents = 6999, supplier_cost_cents = 1500");
    await setSwitches(t.db(), { fulfillment: true });
    await wallet(t.db(), 5000);
    expect(await routeOrder(t.db(), new FakeCj(), id)).toBe("held");
    const alerts = await t.db().query("select kind from alerts where order_id = $1", [id]);
    expect(alerts.rows.map((r) => r.kind)).toContain("order_held");
  });

  it("holds after three CJ failures and never pays twice", async () => {
    const cj = new FakeCj();
    cj.fail = true;
    const id = await paidOrder(t.db(), 1, cj);
    await setSwitches(t.db(), { fulfillment: true });
    await wallet(t.db(), 5000);
    expect(await routeOrder(t.db(), cj, id)).toBe("retry");
    expect(await routeOrder(t.db(), cj, id)).toBe("retry");
    expect(await routeOrder(t.db(), cj, id)).toBe("held");
    expect((await t.db().query("select 1 from spend_ledger")).rowCount).toBe(0); // rolled back each time
  });

  it("holds an order that was charged less than it was priced", async () => {
    const r = await startCheckout(t.db(), new FakeStripe(), { items: [{ sku: SKU.sku, qty: 1 }] }, { storeUrl: STORE });
    if (r.status !== "ok") throw new Error("checkout failed");
    await postStripe(deps(t.db()), completedEvent(r.orderId, 100));
    expect(await status(t.db(), r.orderId)).toBe("held");
  });
});

describe("tracking and customer promises", () => {
  beforeEach(() => freshCatalog(t.db()));

  async function placed() {
    const cj = new FakeCj();
    await setSwitches(t.db(), { fulfillment: true });
    await wallet(t.db(), 5000);
    return paidOrder(t.db(), 1, cj);
  }

  it("records CJ tracking and emails it exactly once", async () => {
    const id = await placed();
    const body = JSON.stringify({ messageId: "m1", type: "LOGISTIC", messageType: "UPDATE", params: { orderId: "CJ1", trackingNumber: "YT123", trackingProvider: "YunExpress", trackingStatus: 1 } });
    const d = deps(t.db());
    const bad = await handleRequest(new Request("https://api.test/webhooks/cj", { method: "POST", body, headers: { sign: "nope" } }), d);
    expect(bad.status).toBe(401);
    const res = await handleRequest(new Request("https://api.test/webhooks/cj", { method: "POST", body, headers: { sign: await signCjPayload(body, OPEN_ID) } }), d);
    expect(res.status).toBe(200);
    await Promise.all(d.jobs);
    expect(await status(t.db(), id)).toBe("shipped");

    const mail = new MemoryMailer();
    expect(await sendTrackingEmails(t.db(), mail, STORE)).toBe(1);
    expect(await sendTrackingEmails(t.db(), mail, STORE)).toBe(0);
    expect(mail.sent[0]!.text).toContain("YT123");
    expect(mail.sent[0]!.to).toBe("buyer@example.com");
  });

  it("keeps going when one email fails", async () => {
    const id = await placed();
    await t.db().query("update orders set tracking_number = 'YT1', status = 'shipped' where id = $1", [id]);
    const broken: Mailer = { send: async () => { throw new Error("down"); } };
    expect(await sendTrackingEmails(t.db(), broken, STORE)).toBe(0);
    expect(await sendTrackingEmails(t.db(), new MemoryMailer(), STORE)).toBe(1); // retried
  });

  it("sends a delay notice 3 days before the promise and alerts Jake", async () => {
    const id = await placed();
    await t.db().query("update orders set promised_by = current_date + 2 where id = $1", [id]);
    const mail = new MemoryMailer();
    expect(await sendDelayNotices(t.db(), mail, STORE)).toBe(1);
    expect(await sendDelayNotices(t.db(), mail, STORE)).toBe(0);
    expect(mail.sent[0]!.text).toContain("full refund");
    expect((await t.db().query("select 1 from alerts where kind = 'delay_notice_sent'")).rowCount).toBe(1);
  });

  it("raises a critical alert when a delay notice cannot be sent", async () => {
    const id = await placed();
    await t.db().query("update orders set promised_by = current_date + 1 where id = $1", [id]);
    const broken: Mailer = { send: async () => { throw new Error("down"); } };
    expect(await sendDelayNotices(t.db(), broken, STORE)).toBe(0);
    expect((await t.db().query("select 1 from alerts where kind = 'delay_notice_failed' and severity = 'critical'")).rowCount).toBe(1);
  });
});

describe("support and the HTTP surface", () => {
  beforeEach(() => freshCatalog(t.db()));

  it("auto-answers 'where is my order' and escalates refunds", async () => {
    const id = await paidOrder(t.db());
    const mail = new MemoryMailer();
    const code = orderCode(id);
    expect(await handleSupportMessage(t.db(), mail, { email: "BUYER@example.com", orderCode: code, text: "When will it arrive?" })).toBe("auto_resolved");
    expect(mail.sent).toHaveLength(1);
    expect(await handleSupportMessage(t.db(), mail, { email: "buyer@example.com", orderCode: code, text: "Where is it? I want a refund" })).toBe("human_queue");
    expect(mail.sent).toHaveLength(1);
    // Wrong email: no order details leak, a person answers.
    expect(await handleSupportMessage(t.db(), mail, { email: "other@example.com", orderCode: code, text: "where is my order" })).toBe("human_queue");
  });

  it("order status needs the matching email", async () => {
    const id = await paidOrder(t.db());
    const ask = (email: string) =>
      handleRequest(new Request("https://api.test/api/order-status", { method: "POST", headers: { origin: STORE }, body: JSON.stringify({ code: orderCode(id), email }) }), deps(t.db()));
    const ok = await ask("buyer@example.com");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: "awaiting_funds" });
    expect((await ask("x@example.com")).status).toBe(404);
  });

  it("allows only the store origin and caps body size", async () => {
    const d = deps(t.db());
    const pre = await handleRequest(new Request("https://api.test/api/checkout", { method: "OPTIONS", headers: { origin: STORE } }), d);
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe(STORE);
    const evil = await handleRequest(new Request("https://api.test/api/checkout", { method: "POST", headers: { origin: "https://evil.test" }, body: "{}" }), d);
    expect(evil.status).toBe(403);
    const big = await handleRequest(new Request("https://api.test/api/checkout", { method: "POST", headers: { origin: STORE }, body: "x".repeat(20000) }), d);
    expect(big.status).toBe(400);
  });

  it("runs a checkout end to end over HTTP", async () => {
    const stripe = new FakeStripe();
    const res = await handleRequest(
      new Request("https://api.test/api/checkout", { method: "POST", headers: { origin: STORE }, body: JSON.stringify({ items: [{ sku: SKU.sku, qty: 3 }], utm: { utm_source: "tiktok", junk: "x" } }) }),
      deps(t.db(), { stripe }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok", url: "https://checkout.stripe.test/1", totalCents: 3 * (4999 - 750) });
    const o = (await t.db().query("select utm from orders")).rows[0];
    expect(o?.utm).toEqual({ utm_source: "tiktok" });
  });

  it("joins the waitlist", async () => {
    const d = deps(t.db());
    const bad = await handleRequest(new Request("https://api.test/api/waitlist", { method: "POST", headers: { origin: STORE }, body: JSON.stringify({ email: "nope" }) }), d);
    expect(bad.status).toBe(422);
    const ok = await handleRequest(new Request("https://api.test/api/waitlist", { method: "POST", headers: { origin: STORE }, body: JSON.stringify({ email: "a@example.com" }) }), d);
    expect(ok.status).toBe(200);
    expect((await t.db().query("select email from waitlist")).rows).toEqual([{ email: "a@example.com" }]);
  });
});
