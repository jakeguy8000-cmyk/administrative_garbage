import { beforeEach, describe, expect, it } from "vitest";
import { guard, type Db } from "@ds/core";
import { parseDollars } from "../src/control/commands.js";
import { handleTelegramUpdate, type TelegramApi } from "../src/control/telegram.js";
import { setSwitches, useTestDb } from "../../../packages/core/test/helpers.js";

const t = useTestDb();
const CHAT = "4242";
const cfg = { chatId: CHAT, webhookSecret: "s" };
const ORDER = "11111111-1111-1111-1111-1111111111c1";

class FakeTelegram implements TelegramApi {
  sent: { text: string; buttons?: { text: string; data: string }[][] }[] = [];
  answers: string[] = [];
  async sendMessage(text: string, buttons?: { text: string; data: string }[][]) {
    this.sent.push({ text, buttons });
    return this.sent.length;
  }
  async answerCallback(_id: string, text: string) {
    this.answers.push(text);
  }
  async editMessage() {}
}

const say = (tg: TelegramApi, text: string, chat = CHAT) =>
  handleTelegramUpdate(t.db(), { message: { chat: { id: chat }, from: { id: 7 }, text } }, cfg, tg);
const press = (tg: TelegramApi, data: string, chat = CHAT) =>
  handleTelegramUpdate(t.db(), { callback_query: { id: "cb", data, from: { id: 7 }, message: { message_id: 1, chat: { id: chat }, text: "x" } } }, cfg, tg);

async function reset(db: Db) {
  await db.query("alter table spend_ledger disable trigger spend_ledger_no_update");
  await db.query("truncate spend_ledger, cash_snapshots, alerts, approvals cascade");
  await db.query("alter table spend_ledger enable trigger spend_ledger_no_update");
  await db.query("delete from product_variants");
  await db.query("delete from products");
  await db.query("delete from suppliers");
  await db.query("update system_state set trading_enabled = false, fulfillment_enabled = false, ads_enabled = false, repricing_enabled = true, ads_unlocked_at = null, tripped_reason = null, tripped_at = null");
  await db.query("insert into orders (id, customer_email, ship_country) values ($1, 'a@example.com', 'US') on conflict (id) do nothing", [ORDER]);
}

const pay = (cents: number) =>
  guard(t.db(), { kind: "supplier_payment", amountCents: cents, orderId: ORDER, idempotencyKey: `k-${Math.random()}` }, async () => "placed");

beforeEach(() => reset(t.db()));

describe("parseDollars", () => {
  it("reads what people type and refuses the rest", () => {
    expect(parseDollars("75")).toBe(7500);
    expect(parseDollars("75.5")).toBe(7550);
    expect(parseDollars("$75.05")).toBe(7505);
    expect(parseDollars("1,250.00")).toBe(125000);
    for (const bad of ["", "-5", "75.555", "abc", "7e3", "0x10", "75.", "1.2.3"]) expect(parseDollars(bad)).toBeNull();
  });
});

describe("Telegram commands", () => {
  it("ignores commands from any other chat", async () => {
    const tg = new FakeTelegram();
    expect(await say(tg, "/wallet 500", "999")).toBe("ignored");
    expect(await say(tg, "/enable trading", "999")).toBe("ignored");
    expect(tg.sent).toEqual([]);
    expect((await t.db().query("select 1 from cash_snapshots")).rowCount).toBe(0);
    expect((await t.db().query("select trading_enabled from system_state")).rows[0]!.trading_enabled).toBe(false);
  });

  it("answers plain chat with nothing and unknown commands with help", async () => {
    const tg = new FakeTelegram();
    expect(await say(tg, "hello")).toMatch(/not a command/);
    expect(tg.sent).toEqual([]);
    expect(await say(tg, "/nope")).toMatch(/Unknown command/);
    expect(tg.sent[0]!.text).toContain("/wallet 75.00");
  });
});

describe("/wallet", () => {
  it("records the CJ balance and opens the cash gate for that amount only", async () => {
    const tg = new FakeTelegram();
    await setSwitches(t.db(), { fulfillment: true });
    expect((await pay(1000)).status).toBe("denied"); // never entered: fail closed

    expect(await say(tg, "/wallet 25.00")).toMatch(/CJ wallet recorded: \$25\.00/);
    expect((await pay(1500)).status).toBe("executed");
    expect(await say(tg, "/wallet")).toMatch(/usable now: \$10\.00/);
    expect(await pay(1500)).toMatchObject({ status: "denied", reason: "insufficient_supplier_funds" });

    // A top-up is entered as the new balance CJ shows, not as the amount added.
    await say(tg, "/wallet 60");
    expect((await pay(1500)).status).toBe("executed");
    expect(await say(tg, "/wallet")).toMatch(/usable now: \$45\.00/);
    expect((await t.db().query("select 1 from alerts where kind = 'wallet_entered'")).rowCount).toBe(2);
  });

  it("keeps Stripe figures from the last snapshot", async () => {
    await t.db().query("insert into cash_snapshots (stripe_available_cents, stripe_pending_cents, supplier_wallet_cents) values (12345, 678, 0)");
    await say(new FakeTelegram(), "/wallet 50");
    const r = (await t.db().query("select stripe_available_cents a, stripe_pending_cents p, supplier_wallet_cents w from cash_snapshots order by id desc limit 1")).rows[0]!;
    expect(r).toEqual({ a: "12345", p: "678", w: "5000" });
  });

  it("refuses typos and records nothing", async () => {
    const tg = new FakeTelegram();
    expect(await say(tg, "/wallet seventy")).toMatch(/Usage/);
    expect(await say(tg, "/wallet -20")).toMatch(/Usage/);
    expect(await say(tg, "/wallet 7500000")).toMatch(/looks like a typo/);
    expect((await t.db().query("select 1 from cash_snapshots")).rowCount).toBe(0);
  });
});

describe("/onboard_cj", () => {
  it("adds CJ pending, and activates it only when Jake presses Approve", async () => {
    const tg = new FakeTelegram();
    expect(await say(tg, "/onboard_cj")).toMatch(/waiting for your approval/);
    const s = (await t.db().query<{ id: string; status: string; credentials_ref: string }>("select id, status, credentials_ref from suppliers")).rows;
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ status: "pending_approval", credentials_ref: "CJ_API_KEY" });

    // The approval goes out right away, with buttons.
    const msg = tg.sent.find((m) => m.text.startsWith("APPROVAL NEEDED (onboard_supplier)"))!;
    const yes = msg.buttons![0]![0]!.data;

    // Asking twice makes no second supplier or approval.
    await say(tg, "/onboard_cj");
    expect((await t.db().query("select 1 from suppliers")).rowCount).toBe(1);
    expect((await t.db().query("select 1 from approvals")).rowCount).toBe(1);

    expect(await press(tg, yes, "999")).toMatch(/wrong chat/);
    expect((await t.db().query("select status from suppliers")).rows[0]!.status).toBe("pending_approval");

    expect(await press(tg, yes)).toMatch(/supplier active/);
    const after = (await t.db().query("select status, approval_id from suppliers")).rows[0]!;
    expect(after.status).toBe("active");
    expect(after.approval_id).not.toBeNull();
    expect(await say(tg, "/onboard_cj")).toMatch(/already an active supplier/);
  });

  it("leaves CJ pending when Jake rejects", async () => {
    const tg = new FakeTelegram();
    await say(tg, "/onboard_cj");
    const no = tg.sent.find((m) => m.buttons)!.buttons![0]![1]!.data;
    expect(await press(tg, no)).toBe("Rejected");
    expect((await t.db().query("select status from suppliers")).rows[0]!.status).toBe("pending_approval");
    // A new request can be made after a rejection.
    await say(tg, "/onboard_cj");
    expect((await t.db().query("select 1 from approvals where status = 'pending'")).rowCount).toBe(1);
  });
});

describe("/enable and /disable", () => {
  const state = async () => (await t.db().query("select trading_enabled t, fulfillment_enabled f, ads_enabled a, repricing_enabled r, tripped_reason from system_state")).rows[0]!;

  it("switches one thing on or off from Jake's chat", async () => {
    const tg = new FakeTelegram();
    expect(await say(tg, "/enable trading")).toMatch(/trading is on[\s\S]*Fulfillment is still off/);
    expect(await say(tg, "/enable fulfillment")).toMatch(/fulfillment is on[\s\S]*\$0 usable/);
    expect(await state()).toMatchObject({ t: true, f: true, a: false });

    expect(await say(tg, "/disable fulfillment")).toBe("fulfillment off.");
    expect(await say(tg, "/disable fulfillment")).toBe("fulfillment already off.");
    expect(await state()).toMatchObject({ t: true, f: false });

    expect(await say(tg, "/disable all")).toMatch(/off/);
    expect(await state()).toMatchObject({ t: false, f: false, a: false, r: true }); // repricing only raises prices: it stays on
    expect((await t.db().query("select 1 from alerts where kind = 'circuit_breaker'")).rowCount).toBe(2);
  });

  it("keeps ads locked until the profit gate has unlocked them", async () => {
    const tg = new FakeTelegram();
    expect(await say(tg, "/enable ads")).toMatch(/still locked/);
    expect((await state()).a).toBe(false);
    await t.db().query("update system_state set ads_unlocked_at = now()");
    expect(await say(tg, "/enable ads")).toMatch(/ads is on/);
    expect((await state()).a).toBe(true);
  });

  it("says why a breaker had tripped when Jake switches it back on", async () => {
    await t.db().query("update system_state set tripped_reason = 'supplier data is stale: CJ'");
    expect(await say(new FakeTelegram(), "/enable fulfillment")).toMatch(/because: supplier data is stale/);
    expect((await state()).tripped_reason).toBeNull();
  });

  it("refuses unknown switch names", async () => {
    const tg = new FakeTelegram();
    expect(await say(tg, "/enable everything")).toMatch(/Usage/);
    expect(await say(tg, "/disable")).toMatch(/Usage/);
    expect(await state()).toMatchObject({ t: false, f: false });
  });
});
