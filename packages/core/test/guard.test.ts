import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decideApproval, guard, requestApproval, type Db } from "../src/index.js";
import { setSwitches, useTestDb } from "./helpers.js";

const t = useTestDb();
let n = 0;
const key = () => `k-${++n}-${Math.random()}`;
const ORDER = "11111111-1111-1111-1111-111111111111";
const OTHER_ORDER = "22222222-2222-2222-2222-222222222222";
const CAMPAIGN = "33333333-3333-3333-3333-333333333333";

beforeAll(async () => {
  for (const id of [ORDER, OTHER_ORDER]) {
    await t.db().query("insert into orders (id, customer_email, ship_country) values ($1, 'a@example.com', 'US')", [id]);
  }
});

async function snapshot(db: Db, walletCents: number, stripeCents = 0, minutesAgo = 0) {
  await db.query(
    `insert into cash_snapshots (stripe_available_cents, stripe_pending_cents, supplier_wallet_cents, taken_at)
     values ($1, 0, $2, now() - make_interval(mins => $3))`,
    [stripeCents, walletCents, minutesAgo],
  );
}

describe("guard: supplier payments", () => {
  beforeEach(async () => {
    const db = t.db();
    await db.query("truncate cash_snapshots, alerts");
    await db.query("alter table spend_ledger disable trigger spend_ledger_no_update");
    await db.query("truncate spend_ledger cascade");
    await db.query("alter table spend_ledger enable trigger spend_ledger_no_update");
    await setSwitches(db, { fulfillment: true });
  });

  it("is off by default: fulfillment starts switched off", async () => {
    const db = t.db();
    await setSwitches(db, { fulfillment: false });
    await snapshot(db, 10_000);
    const r = await guard(db, { kind: "supplier_payment", amountCents: 1200, orderId: ORDER, idempotencyKey: key() }, async () => "placed");
    expect(r).toMatchObject({ status: "denied", reason: "kill_switch" });
  });

  it("places the order and writes the ledger when cash covers it", async () => {
    const db = t.db();
    await snapshot(db, 5_000);
    const r = await guard(db, { kind: "supplier_payment", amountCents: 1200, orderId: ORDER, idempotencyKey: key() }, async () => "placed");
    expect(r.status).toBe("executed");
    const { rows } = await db.query("select kind, amount_cents from spend_ledger");
    expect(rows).toEqual([{ kind: "supplier_payment", amount_cents: "1200" }]);
  });

  it("denies when there is no cash snapshot (fail closed)", async () => {
    const r = await guard(t.db(), { kind: "supplier_payment", amountCents: 1200, orderId: ORDER, idempotencyKey: key() }, async () => 1);
    expect(r).toMatchObject({ status: "denied", reason: "no_cash_snapshot" });
  });

  it("subtracts payments made since the snapshot (the cash gate)", async () => {
    const db = t.db();
    await snapshot(db, 2_000);
    const ok = await guard(db, { kind: "supplier_payment", amountCents: 1500, orderId: ORDER, idempotencyKey: key() }, async () => 1);
    expect(ok.status).toBe("executed");
    const no = await guard(db, { kind: "supplier_payment", amountCents: 1000, orderId: ORDER, idempotencyKey: key() }, async () => 1);
    expect(no).toMatchObject({ status: "denied", reason: "insufficient_supplier_funds" });
    const alerts = await db.query("select kind from alerts");
    expect(alerts.rows).toEqual([{ kind: "guard_denied_supplier_payment" }]);
  });

  it("enforces the single-order and daily payout caps", async () => {
    const db = t.db();
    await snapshot(db, 100_000);
    const big = await guard(db, { kind: "supplier_payment", amountCents: 6001, orderId: ORDER, idempotencyKey: key() }, async () => 1);
    expect(big).toMatchObject({ status: "denied", reason: "over_single_order_cap" });
    for (let i = 0; i < 4; i++) {
      const r = await guard(db, { kind: "supplier_payment", amountCents: 5000, orderId: ORDER, idempotencyKey: key() }, async () => 1);
      expect(r.status).toBe("executed");
    }
    const over = await guard(db, { kind: "supplier_payment", amountCents: 100, orderId: ORDER, idempotencyKey: key() }, async () => 1);
    expect(over).toMatchObject({ status: "denied", reason: "over_daily_supplier_cap" });
  });

  it("is idempotent: the same key never pays twice", async () => {
    const db = t.db();
    await snapshot(db, 10_000);
    const k = key();
    let calls = 0;
    const a = await guard(db, { kind: "supplier_payment", amountCents: 1200, orderId: ORDER, idempotencyKey: k }, async () => ++calls);
    const b = await guard(db, { kind: "supplier_payment", amountCents: 1200, orderId: ORDER, idempotencyKey: k }, async () => ++calls);
    expect(a.status).toBe("executed");
    expect(b.status).toBe("duplicate");
    expect(calls).toBe(1);
  });

  it("leaves no ledger row when the outbound call fails", async () => {
    const db = t.db();
    await snapshot(db, 10_000);
    await expect(
      guard(db, { kind: "supplier_payment", amountCents: 1200, orderId: ORDER, idempotencyKey: key() }, async () => {
        throw new Error("CJ is down");
      }),
    ).rejects.toThrow("CJ is down");
    const { rows } = await db.query("select count(*)::int c from spend_ledger");
    expect(rows[0]).toEqual({ c: 0 });
  });

  it("serializes concurrent payments so two cannot both spend the same cash", async () => {
    const db = t.db();
    await snapshot(db, 2_000);
    const run = () =>
      guard(db, { kind: "supplier_payment", amountCents: 1500, orderId: ORDER, idempotencyKey: key() }, async () => {
        await new Promise((r) => setTimeout(r, 50));
        return 1;
      });
    const results = await Promise.all([run(), run(), run()]);
    expect(results.filter((r) => r.status === "executed")).toHaveLength(1);
  });
});

describe("guard: refunds", () => {
  beforeEach(async () => {
    const db = t.db();
    await db.query("truncate cash_snapshots");
  });

  it("auto-approves a small refund the Stripe balance covers", async () => {
    const db = t.db();
    await snapshot(db, 0, 10_000);
    const r = await guard(db, { kind: "refund", amountCents: 2500, orderId: ORDER, idempotencyKey: key() }, async () => "re_1");
    expect(r.status).toBe("executed");
  });

  it("requires a matching, unused approval above $25", async () => {
    const db = t.db();
    await snapshot(db, 0, 10_000);
    const none = await guard(db, { kind: "refund", amountCents: 4000, orderId: ORDER, idempotencyKey: key() }, async () => 1);
    expect(none).toMatchObject({ status: "denied", reason: "needs_approval" });

    const pending = await requestApproval(db, "refund", { orderId: ORDER }, "damaged item", 4000);
    const notYet = await guard(db, { kind: "refund", amountCents: 4000, orderId: ORDER, idempotencyKey: key(), approvalId: pending }, async () => 1);
    expect(notYet).toMatchObject({ status: "denied", reason: "invalid_approval" });

    expect(await decideApproval(db, pending, true, "jake")).toBe(true);
    const ok = await guard(db, { kind: "refund", amountCents: 4000, orderId: ORDER, idempotencyKey: key(), approvalId: pending }, async () => 1);
    expect(ok.status).toBe("executed");

    const reused = await guard(db, { kind: "refund", amountCents: 4000, orderId: ORDER, idempotencyKey: key(), approvalId: pending }, async () => 1);
    expect(reused).toMatchObject({ status: "denied", reason: "invalid_approval" });
  });

  it("rejects an approval for a different order or a smaller amount", async () => {
    const db = t.db();
    await snapshot(db, 0, 10_000);
    const other = await requestApproval(db, "refund", { orderId: OTHER_ORDER }, "x", 9000);
    await decideApproval(db, other, true, "jake");
    const r1 = await guard(db, { kind: "refund", amountCents: 4000, orderId: ORDER, idempotencyKey: key(), approvalId: other }, async () => 1);
    expect(r1).toMatchObject({ status: "denied", reason: "invalid_approval" });
    const small = await requestApproval(db, "refund", { orderId: ORDER }, "x", 3000);
    await decideApproval(db, small, true, "jake");
    const r2 = await guard(db, { kind: "refund", amountCents: 4000, orderId: ORDER, idempotencyKey: key(), approvalId: small }, async () => 1);
    expect(r2).toMatchObject({ status: "denied", reason: "invalid_approval" });
  });

  it("never auto-refunds past the Stripe balance or on a stale snapshot", async () => {
    const db = t.db();
    await snapshot(db, 0, 1_000);
    const r = await guard(db, { kind: "refund", amountCents: 2000, orderId: ORDER, idempotencyKey: key() }, async () => 1);
    expect(r).toMatchObject({ status: "denied", reason: "insufficient_stripe_balance" });
    await db.query("truncate cash_snapshots");
    await snapshot(db, 0, 10_000, 120);
    const s = await guard(db, { kind: "refund", amountCents: 2000, orderId: ORDER, idempotencyKey: key() }, async () => 1);
    expect(s).toMatchObject({ status: "denied", reason: "stale_cash_snapshot" });
  });
});

describe("guard: ad budgets", () => {
  it("denies every budget at launch: ads are off and caps are $0", async () => {
    const db = t.db();
    const off = await guard(db, { kind: "ad_budget_change", amountCents: 500, adCampaignId: CAMPAIGN, idempotencyKey: key() }, async () => 1);
    expect(off).toMatchObject({ status: "denied", reason: "kill_switch" });
    await setSwitches(db, { ads: true });
    const capped = await guard(db, { kind: "ad_budget_change", amountCents: 500, adCampaignId: CAMPAIGN, idempotencyKey: key() }, async () => 1);
    expect(capped).toMatchObject({ status: "denied", reason: "over_daily_ad_cap" });
  });

  it("needs approval above the approval line once caps allow it", async () => {
    const db = t.db();
    await setSwitches(db, { ads: true });
    await db.query("update guardrails set daily_ad_cap_cents = 5000, monthly_ad_cap_cents = 100000");
    const small = await guard(db, { kind: "ad_budget_change", amountCents: 1000, adCampaignId: CAMPAIGN, idempotencyKey: key() }, async () => 1);
    expect(small.status).toBe("executed");
    const big = await guard(db, { kind: "ad_budget_change", amountCents: 2000, adCampaignId: CAMPAIGN, idempotencyKey: key() }, async () => 1);
    expect(big).toMatchObject({ status: "denied", reason: "needs_approval" });
  });
});
