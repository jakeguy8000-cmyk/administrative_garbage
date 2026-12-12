import { beforeEach, describe, expect, it } from "vitest";
import { requestApproval, type Db } from "@ds/core";
import type { CjProduct, FreightQuote, SupplierApi } from "../src/cj/client.js";
import { handleRequest, type RouterDeps } from "../src/http/router.js";
import { signStripePayload } from "../src/http/signature.js";
import { MemoryMailer } from "../src/mail.js";
import { handleTelegramUpdate, sendPendingApprovals, type TelegramApi } from "../src/control/telegram.js";
import { dashboardSummary } from "../src/control/dashboard.js";
import { checkAdsUnlock, evaluateAds, organicKill, refundKill, type AdsApi } from "../src/jobs/marketing.js";
import { sendCartRecoveries, unsubscribeUrl, type RecoveryConfig } from "../src/jobs/recovery.js";
import { importCandidate, publishApproved, scoreCandidates } from "../src/jobs/scoring.js";
import { loadGuardrails } from "@ds/core";
import { SUPPLIER_ID, seedCatalog, setSwitches, useTestDb } from "../../../packages/core/test/helpers.js";

const t = useTestDb();
const PRODUCT = "00000000-0000-0000-0000-0000000000b1";
const CHAT = "4242";

class FakeCj implements SupplierApi {
  stock = 500;
  async getProduct(pid: string): Promise<CjProduct> {
    return { pid, name: "Magnetic Desk Lamp", variants: [{ vid: "V1", sku: "LAMP-BLK", costCents: 1200, stock: this.stock }, { vid: "V2", sku: "LAMP-WHT", costCents: 1250, stock: this.stock }] };
  }
  async freightQuote(): Promise<FreightQuote[]> {
    return [{ method: "Slow", priceCents: 200, daysMin: 15, daysMax: 25 }, { method: "CJPacket", priceCents: 400, daysMin: 5, daysMax: 8 }];
  }
}

class FakeTelegram implements TelegramApi {
  sent: { text: string; buttons?: unknown }[] = [];
  answers: string[] = [];
  async sendMessage(text: string, buttons?: unknown) {
    this.sent.push({ text, buttons });
    return this.sent.length;
  }
  async answerCallback(_id: string, text: string) {
    this.answers.push(text);
  }
  async editMessage() {}
}

class FakeAds implements AdsApi {
  paused: string[] = [];
  budgets: [string, number][] = [];
  async pause(c: { externalCampaignId: string }) {
    this.paused.push(c.externalCampaignId);
  }
  async setDailyBudget(c: { externalCampaignId: string }, cents: number) {
    this.budgets.push([c.externalCampaignId, cents]);
  }
}

async function reset(db: Db) {
  await db.query(`truncate order_items, orders, refunds, disputes, spend_ledger, alerts, cash_snapshots, webhook_events, customer_emails,
                  support_tickets, waitlist, ad_decisions, ad_metrics, ad_campaigns, approvals, daily_pnl, cart_recoveries, email_optouts, price_history cascade`);
  await db.query("delete from product_variants");
  await db.query("delete from products");
  await db.query("update system_state set ads_enabled = false, ads_unlocked_at = null");
  await db.query("update guardrails set daily_ad_cap_cents = 0, monthly_ad_cap_cents = 0");
  await setSwitches(db, { trading: true, fulfillment: false });
}

async function order(db: Db, opts: { paidDaysAgo?: number; refunded?: number; utm?: Record<string, string>; email?: string } = {}) {
  const v = (await db.query<{ id: string }>("select id from product_variants limit 1")).rows[0]!;
  const o = await db.query<{ id: string }>(
    `insert into orders (customer_email, ship_country, status, subtotal_cents, total_cents, paid_at, refunded_cents, utm)
     values ($1, 'US', 'placed', 4999, 4999, now() - make_interval(days => $2), $3, $4) returning id`,
    [opts.email ?? "a@example.com", opts.paidDaysAgo ?? 1, opts.refunded ?? 0, JSON.stringify(opts.utm ?? {})],
  );
  await db.query("insert into order_items (order_id, variant_id, qty, unit_price_cents, unit_landed_cents_snapshot) values ($1, $2, 1, 4999, 1600)", [o.rows[0]!.id, v.id]);
  return o.rows[0]!.id;
}

describe("scoring pipeline", () => {
  beforeEach(async () => {
    await reset(t.db());
    await t.db().query(
      "insert into suppliers (id, name, platform, status, on_time_rate, defect_rate) values ($1, 'CJ', 'cjdropshipping', 'active', 0.95, 0.01) on conflict (id) do update set status = 'active', on_time_rate = 0.95, defect_rate = 0.01",
      [SUPPLIER_ID],
    );
  });

  it("imports, scores and publishes a good product at the .99 under the competitor median", async () => {
    const id = await importCandidate(t.db(), new FakeCj(), { supplierId: SUPPLIER_ID, pid: "P1", competitorMedianCents: 5500, contentPotential: 0.8, saturationScore: 20 });
    const v = (await t.db().query("select freight_method, ship_days_max, is_purchasable from product_variants where product_id = $1 order by sku", [id])).rows;
    expect(v[0]).toMatchObject({ freight_method: "CJPacket", ship_days_max: 8, is_purchasable: false }); // fast enough beats cheaper

    expect(await scoreCandidates(t.db())).toMatchObject({ approved: 1, rejected: 0 });
    expect(await publishApproved(t.db())).toMatchObject({ published: 1 });
    const p = (await t.db().query("select status, slug, score from products where id = $1", [id])).rows[0]!;
    expect(p.status).toBe("published");
    expect(p.slug).toMatch(/^magnetic-desk-lamp-/);
    const prices = (await t.db().query("select price_cents, floor_price_cents, is_purchasable from product_variants where product_id = $1", [id])).rows;
    for (const r of prices) {
      expect(Number(r.price_cents)).toBe(5499);
      expect(Number(r.price_cents)).toBeGreaterThanOrEqual(Number(r.floor_price_cents));
      expect(r.is_purchasable).toBe(true);
    }
    expect((await t.db().query("select 1 from price_history where reason = 'initial'")).rowCount).toBe(2);
  });

  it("rejects with every reason recorded", async () => {
    const cj = new FakeCj();
    cj.stock = 30;
    const id = await importCandidate(t.db(), cj, { supplierId: SUPPLIER_ID, pid: "P2", competitorMedianCents: 2000, attributes: ["liquid"] });
    await scoreCandidates(t.db());
    const p = (await t.db().query<{ status: string; rejection_reasons: string[] }>("select status, rejection_reasons from products where id = $1", [id])).rows[0]!;
    expect(p.status).toBe("rejected");
    expect(p.rejection_reasons.join("|")).toMatch(/liquid/);
    expect(p.rejection_reasons.join("|")).toMatch(/safety stock/);
    expect(p.rejection_reasons.join("|")).toMatch(/competitor median/);
  });

  it("blocks publishing when the rules no longer hold", async () => {
    const id = await importCandidate(t.db(), new FakeCj(), { supplierId: SUPPLIER_ID, pid: "P3", competitorMedianCents: 5500, contentPotential: 0.8, saturationScore: 20 });
    await scoreCandidates(t.db());
    await t.db().query("update product_variants set supplier_stock = 40 where product_id = $1", [id]);
    expect(await publishApproved(t.db())).toMatchObject({ published: 0, rejected: 1 });
    expect((await t.db().query("select 1 from alerts where kind = 'publish_blocked'")).rowCount).toBe(1);
  });
});

describe("kill rules", () => {
  beforeEach(async () => {
    await reset(t.db());
    await seedCatalog(t.db(), [{ sku: "A", vid: "VA", costCents: 1200, shipCents: 400, priceCents: 4999 }]);
  });

  it("pauses a product with no sales 30 days after publishing, and only then", async () => {
    const g = await loadGuardrails(t.db());
    await t.db().query("update products set published_at = now() - interval '29 days'");
    expect(await organicKill(t.db(), g)).toBe(0);
    await t.db().query("update products set published_at = now() - interval '31 days'");
    expect(await organicKill(t.db(), g)).toBe(1);
    expect((await t.db().query("select status, auto_paused_reason from products")).rows[0]).toEqual({ status: "paused", auto_paused_reason: "no_sales" });
  });

  it("keeps a product that sold", async () => {
    await t.db().query("update products set published_at = now() - interval '40 days'");
    await order(t.db());
    expect(await organicKill(t.db(), await loadGuardrails(t.db()))).toBe(0);
  });

  it("delists on refund rate only after 20 orders", async () => {
    const g = await loadGuardrails(t.db());
    for (let i = 0; i < 19; i++) await order(t.db(), { refunded: i < 3 ? 4999 : 0 });
    expect(await refundKill(t.db(), g)).toBe(0); // 3/19 refunded, but under 20 orders
    await order(t.db());
    expect(await refundKill(t.db(), g)).toBe(1); // 3/20 = 15% > 5%
    expect((await t.db().query("select status from products")).rows[0]!.status).toBe("delisted");
    expect((await t.db().query("select bool_or(is_purchasable) b from product_variants")).rows[0]!.b).toBe(false);
  });
});

describe("ads unlock, Telegram approvals and kill/scale", () => {
  beforeEach(async () => {
    await reset(t.db());
    await seedCatalog(t.db(), [{ sku: "A", vid: "VA", costCents: 1200, shipCents: 400, priceCents: 4999 }]);
  });

  let day = 0;
  async function profit(cents: number) {
    day++;
    await t.db().query("insert into daily_pnl (pnl_date, product_id, revenue_cents) values (current_date - $2::int, null, $1)", [cents, day]);
  }

  it("stays locked under $300 of profit and asks Jake once above it", async () => {
    const g = await loadGuardrails(t.db());
    await profit(29_999);
    expect(await checkAdsUnlock(t.db(), g)).toBeNull();
    await profit(10_000);
    const id = await checkAdsUnlock(t.db(), g);
    expect(id).not.toBeNull();
    expect(await checkAdsUnlock(t.db(), g)).toBeNull(); // no second request
    const a = (await t.db().query("select payload from approvals where id = $1", [id])).rows[0]!.payload;
    expect(a).toMatchObject({ kind: "unlock_ads", monthlyCapCents: 19_999, dailyCapCents: 666 }); // 50% of $399.99
  });

  it("unlocks ads only through Jake's own chat", async () => {
    await profit(40_000);
    const id = (await checkAdsUnlock(t.db(), await loadGuardrails(t.db())))!;
    const tg = new FakeTelegram();
    expect(await sendPendingApprovals(t.db(), tg)).toBe(1);
    expect(await sendPendingApprovals(t.db(), tg)).toBe(0);
    const press = (chat: string, yn: string) => ({ callback_query: { id: "cb", data: `ap:${id}:${yn}`, from: { id: 1 }, message: { message_id: 1, chat: { id: chat }, text: "x" } } });

    expect(await handleTelegramUpdate(t.db(), press("999", "y"), { chatId: CHAT, webhookSecret: "s" }, tg)).toMatch(/wrong chat/);
    expect((await t.db().query("select ads_enabled from system_state")).rows[0]!.ads_enabled).toBe(false);

    expect(await handleTelegramUpdate(t.db(), press(CHAT, "y"), { chatId: CHAT, webhookSecret: "s" }, tg)).toMatch(/ads unlocked/);
    const s = (await t.db().query("select ads_enabled, ads_unlocked_at from system_state")).rows[0]!;
    expect(s.ads_enabled).toBe(true);
    expect(s.ads_unlocked_at).not.toBeNull();
    expect(Number((await t.db().query("select monthly_ad_cap_cents from guardrails")).rows[0]!.monthly_ad_cap_cents)).toBe(20_000);
    // A second press does nothing.
    expect(await handleTelegramUpdate(t.db(), press(CHAT, "y"), { chatId: CHAT, webhookSecret: "s" }, tg)).toMatch(/already expired or was decided/);
  });

  async function campaign(budget = 1000) {
    const c = await t.db().query<{ id: string }>(
      "insert into ad_campaigns (platform, external_campaign_id, product_id, status, daily_budget_cents) values ('tiktok', 'camp1', $1, 'active', $2) returning id",
      [PRODUCT, budget],
    );
    return c.rows[0]!.id;
  }
  async function spend(id: string, cents: number, hoursAgo = 1) {
    await t.db().query("insert into ad_metrics (ad_campaign_id, product_id, bucket_start, spend_cents) values ($1, $2, date_trunc('hour', now()) - make_interval(hours => $3), $4)", [id, PRODUCT, hoursAgo, cents]);
  }
  async function unlock(daysAgo: number) {
    await t.db().query("update system_state set ads_enabled = true, ads_unlocked_at = now() - make_interval(days => $1)", [daysAgo]);
    await t.db().query("update guardrails set daily_ad_cap_cents = 5000, monthly_ad_cap_cents = 100000");
  }

  it("only logs decisions during shadow mode", async () => {
    await unlock(3);
    const id = await campaign();
    await spend(id, 7000); // break-even CPA is $30.49; 2x is $60.98
    const ads = new FakeAds();
    expect(await evaluateAds(t.db(), ads)).toMatchObject({ kill: 1 });
    expect(ads.paused).toEqual([]);
    expect((await t.db().query("select shadow, executed_at from ad_decisions")).rows[0]).toEqual({ shadow: true, executed_at: null });
  });

  it("kills a campaign at 2x break-even CPA with no profitable orders", async () => {
    await unlock(20);
    const id = await campaign();
    await spend(id, 3000);
    const ads = new FakeAds();
    expect(await evaluateAds(t.db(), ads)).toMatchObject({ kill: 0 }); // not enough spend yet
    await spend(id, 3500, 2);
    expect(await evaluateAds(t.db(), ads)).toMatchObject({ kill: 1 });
    expect(ads.paused).toEqual(["camp1"]);
    expect((await t.db().query("select status from ad_campaigns")).rows[0]!.status).toBe("killed");
  });

  it("scales a winner by 20%, and asks Jake when the new budget is over the approval line", async () => {
    await unlock(20);
    const id = await campaign(800);
    await spend(id, 5000);
    for (let i = 0; i < 5; i++) await order(t.db(), { utm: { utm_campaign: "camp1" } });
    const ads = new FakeAds();
    expect(await evaluateAds(t.db(), ads)).toMatchObject({ scale: 1 });
    expect(ads.budgets).toEqual([["camp1", 960]]); // under the $10 approval line: executed
    expect(await evaluateAds(t.db(), ads)).toMatchObject({ scale: 0 }); // once per 24 hours

    await t.db().query("delete from ad_decisions");
    await t.db().query("update ad_campaigns set daily_budget_cents = 1000");
    expect(await evaluateAds(t.db(), ads)).toMatchObject({ scale: 1, approvals: 1 });
    expect(ads.budgets).toHaveLength(1);
    expect((await t.db().query("select action::text, amount_cents from approvals")).rows[0]).toEqual({ action: "scale_ad_budget", amount_cents: "1200" });
  });
});

describe("cart recovery", () => {
  const cfg: RecoveryConfig = { storeName: "Test Store", apiUrl: "https://api.test", unsubscribeSecret: "unsub-secret", postalAddress: "1 Main St, Austin, TX" };
  beforeEach(async () => {
    await reset(t.db());
    await seedCatalog(t.db(), [{ sku: "A", vid: "VA", costCents: 1200, shipCents: 400, priceCents: 4999 }]);
    await t.db().query("update product_variants set freight_method = 'CJPacket', ship_days_max = 9, freight_checked_at = now()");
  });

  async function pendingOrder() {
    const v = (await t.db().query<{ id: string }>("select id from product_variants")).rows[0]!;
    const o = (await t.db().query<{ id: string }>(
      "insert into orders (ship_country, status, subtotal_cents, total_cents, stripe_checkout_session_id) values ('US', 'pending_payment', 4999, 4999, 'cs_old') returning id",
    )).rows[0]!.id;
    await t.db().query("insert into order_items (order_id, variant_id, qty, unit_price_cents, unit_landed_cents_snapshot) values ($1, $2, 1, 4999, 1600)", [o, v.id]);
    return o;
  }

  function deps(): RouterDeps & { jobs: Promise<unknown>[] } {
    const jobs: Promise<unknown>[] = [];
    return {
      db: t.db(), stripe: { createCheckoutSession: async () => ({ id: "x", url: "x" }) }, cj: { createOrder: async () => { throw new Error("no"); } },
      mailer: new MemoryMailer(), storeOrigin: "https://shop.test", storeUrl: "https://shop.test", stripeWebhookSecret: "whsec", cjOpenId: "o",
      waitUntil: (p) => jobs.push(p), jobs, unsubscribeSecret: cfg.unsubscribeSecret, adminPassword: "a-long-admin-password",
    };
  }

  async function post(d: ReturnType<typeof deps>, evt: unknown) {
    const body = JSON.stringify(evt);
    const sig = await signStripePayload(body, "whsec", Math.floor(Date.now() / 1000));
    const res = await handleRequest(new Request("https://api.test/webhooks/stripe", { method: "POST", body, headers: { "stripe-signature": sig } }), d);
    await Promise.all(d.jobs);
    return res;
  }

  const expired = (orderId: string, consent: string) => ({
    id: `evt_exp_${consent}`, type: "checkout.session.expired",
    data: { object: { id: "cs_old", client_reference_id: orderId, customer_details: { email: "Buyer@Example.com" }, consent: { promotions: consent }, after_expiration: { recovery: { url: "https://buy.stripe.com/r/test_1" } } } },
  });

  it("emails one reminder to an opted-in customer, with a working unsubscribe", async () => {
    const id = await pendingOrder();
    await post(deps(), expired(id, "opt_in"));
    expect((await t.db().query("select status, hold_reason from orders")).rows[0]).toEqual({ status: "cancelled", hold_reason: "checkout expired" });

    const mail = new MemoryMailer();
    expect(await sendCartRecoveries(t.db(), mail, cfg)).toMatchObject({ sent: 1 });
    expect(await sendCartRecoveries(t.db(), mail, cfg)).toMatchObject({ sent: 0 });
    const m = mail.sent[0]!;
    expect(m.to).toBe("buyer@example.com");
    expect(m.text).toContain("https://buy.stripe.com/r/test_1");
    expect(m.text).toContain(cfg.postalAddress);
    expect(m.text).not.toMatch(/% off|discount|coupon/i);
    expect(m.headers?.["List-Unsubscribe"]).toContain("/unsubscribe?");

    const u = new URL(await unsubscribeUrl(cfg, "buyer@example.com"));
    const d = deps();
    const bad = await handleRequest(new Request(`https://api.test/unsubscribe?e=buyer%40example.com&t=wrong`, { method: "POST" }), d);
    expect(bad.status).toBe(400);
    const get = await handleRequest(new Request(`https://api.test${u.pathname}${u.search}`), d);
    expect(get.status).toBe(200);
    expect((await t.db().query("select 1 from email_optouts")).rowCount).toBe(0); // GET only shows the button
    const ok = await handleRequest(new Request(`https://api.test${u.pathname}${u.search}`, { method: "POST" }), d);
    expect(ok.status).toBe(200);
    expect((await t.db().query("select email from email_optouts")).rows).toEqual([{ email: "buyer@example.com" }]);
  });

  it("sends nothing without consent", async () => {
    const id = await pendingOrder();
    await post(deps(), expired(id, "opt_out"));
    expect((await t.db().query("select 1 from cart_recoveries")).rowCount).toBe(0);
  });

  it("completes the original order when the recovery link is paid", async () => {
    const id = await pendingOrder();
    const d = deps();
    await post(d, expired(id, "opt_in"));
    const paid = {
      id: "evt_rec", type: "checkout.session.completed",
      data: { object: { id: "cs_new", recovered_from: "cs_old", client_reference_id: id, payment_status: "paid", payment_intent: "pi_rec", amount_total: 4999,
        total_details: { amount_tax: 0, amount_shipping: 0 }, customer_details: { email: "buyer@example.com", name: "Pat" },
        collected_information: { shipping_details: { name: "Pat", address: { line1: "1 Main", city: "Austin", state: "TX", postal_code: "78701", country: "US" } } } } },
    };
    await post(d, paid);
    const o = (await t.db().query("select status, recovered_from_session, stripe_checkout_session_id from orders where id = $1", [id])).rows[0]!;
    expect(o.recovered_from_session).toBe("cs_old");
    expect(o.stripe_checkout_session_id).toBe("cs_new");
    expect(["paid", "awaiting_funds"]).toContain(o.status);
  });
});

describe("control surfaces", () => {
  beforeEach(() => reset(t.db()));

  it("protects /admin with a password and shows the dashboard", async () => {
    const d = { db: t.db(), stripe: { createCheckoutSession: async () => ({ id: "x", url: "x" }) }, cj: { createOrder: async () => { throw new Error("no"); } },
      mailer: new MemoryMailer(), storeOrigin: "https://shop.test", storeUrl: "https://shop.test", stripeWebhookSecret: "w", cjOpenId: "o",
      waitUntil: () => undefined, adminPassword: "a-long-admin-password" } satisfies RouterDeps;
    expect((await handleRequest(new Request("https://api.test/admin"), d)).status).toBe(401);
    const wrong = await handleRequest(new Request("https://api.test/admin", { headers: { authorization: `Basic ${btoa("jake:nope")}` } }), d);
    expect(wrong.status).toBe(401);
    await t.db().query("insert into alerts (severity, kind, message) values ('critical', 'test', '<script>x</script>')");
    const ok = await handleRequest(new Request("https://api.test/admin", { headers: { authorization: `Basic ${btoa("jake:a-long-admin-password")}` } }), d);
    expect(ok.status).toBe(200);
    const page = await ok.text();
    expect(page).toContain("Store control");
    expect(page).not.toContain("<script>x");
    expect((await handleRequest(new Request("https://api.test/admin", { headers: { authorization: `Basic ${btoa("jake:x")}` } }), { ...d, adminPassword: "short" })).status).toBe(401);
  });

  it("refuses Telegram webhooks without the secret", async () => {
    const tg = new FakeTelegram();
    const d = { db: t.db(), stripe: { createCheckoutSession: async () => ({ id: "x", url: "x" }) }, cj: { createOrder: async () => { throw new Error("no"); } },
      mailer: new MemoryMailer(), storeOrigin: "https://shop.test", storeUrl: "https://shop.test", stripeWebhookSecret: "w", cjOpenId: "o",
      waitUntil: () => undefined, telegram: { api: tg, cfg: { chatId: CHAT, webhookSecret: "tg-secret" } } } satisfies RouterDeps;
    const body = JSON.stringify({ message: { chat: { id: CHAT }, text: "/status" } });
    expect((await handleRequest(new Request("https://api.test/webhooks/telegram", { method: "POST", body }), d)).status).toBe(403);
    const ok = await handleRequest(new Request("https://api.test/webhooks/telegram", { method: "POST", body, headers: { "x-telegram-bot-api-secret-token": "tg-secret" } }), d);
    expect(ok.status).toBe(200);
    expect(tg.sent[0]!.text).toContain("Trading on");
  });

  it("summarizes the store for the daily digest", async () => {
    await requestApproval(t.db(), "release_held_order", { orderId: "x" }, "test");
    const s = await dashboardSummary(t.db());
    expect(s).toContain("Approvals waiting: 1");
    expect(s).toContain("Last 30 days");
  });
});
