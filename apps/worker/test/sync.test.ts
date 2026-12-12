import { beforeEach, describe, expect, it } from "vitest";
import type { CjProduct, FreightQuote, SupplierApi } from "../src/cj/client.js";
import { sweepStaleVariants, syncSupplierBatch } from "../src/jobs/supplierSync.js";
import { syncFreight } from "../src/jobs/freightSync.js";
import { seedCatalog, useTestDb } from "../../../packages/core/test/helpers.js";

const t = useTestDb();
const PRODUCT = "00000000-0000-0000-0000-0000000000b1";

class FakeCj implements SupplierApi {
  products = new Map<string, CjProduct>();
  freight = new Map<string, FreightQuote[]>();
  fail = false;
  async getProduct(pid: string) {
    if (this.fail) throw new Error("CJ timeout");
    const p = this.products.get(pid);
    if (!p) throw new Error("not found");
    return structuredClone(p);
  }
  async freightQuote(vid: string) {
    return this.freight.get(vid) ?? [];
  }
  set(variants: { vid: string; cost: number; stock: number | null }[]) {
    this.products.set("CJ-PID-1", {
      pid: "CJ-PID-1",
      name: "Lamp",
      variants: variants.map((v) => ({ vid: v.vid, sku: null, costCents: v.cost, stock: v.stock })),
    });
  }
}

async function variant(sku: string) {
  const { rows } = await t.db().query<any>(
    "select supplier_cost_cents::int cost, price_cents::int price, floor_price_cents::int floor, supplier_stock stock, is_purchasable from product_variants where sku = $1",
    [sku],
  );
  return rows[0];
}
async function product() {
  const { rows } = await t.db().query<any>("select status, auto_paused_reason, healthy_sync_count from products where id = $1", [PRODUCT]);
  return rows[0];
}

describe("supplier sync", () => {
  let cj: FakeCj;
  beforeEach(async () => {
    const db = t.db();
    await db.query("delete from price_history; delete from product_variants; delete from alerts; delete from products; delete from job_runs");
    await seedCatalog(db, [
      { sku: "A", vid: "V1", costCents: 800, shipCents: 400, priceCents: 3499 },
      { sku: "B", vid: "V2", costCents: 800, shipCents: 400, priceCents: 3499 },
    ]);
    cj = new FakeCj();
  });

  it("updates stock and keeps price when cost is unchanged", async () => {
    cj.set([{ vid: "V1", cost: 800, stock: 300 }, { vid: "V2", cost: 800, stock: 250 }]);
    const r = await syncSupplierBatch(t.db(), cj);
    expect(r).toMatchObject({ products: 1, failed: 0, repriced: 0, paused: 0 });
    expect(await variant("A")).toMatchObject({ stock: 300, price: 3499, floor: 3099, is_purchasable: true });
  });

  it("raises the price to the new floor when cost rises under 15%", async () => {
    cj.set([{ vid: "V1", cost: 900, stock: 300 }, { vid: "V2", cost: 800, stock: 300 }]); // landed 1200 -> 1300, +8.3%
    await t.db().query("update product_variants set floor_price_cents = 3099, price_cents = 3099 where sku = 'A'");
    const r = await syncSupplierBatch(t.db(), cj);
    expect(r.repriced).toBe(1);
    expect(await variant("A")).toMatchObject({ cost: 900, floor: 3299, price: 3299, is_purchasable: true });
    const h = await t.db().query<any>("select reason, old_price_cents::int o, new_price_cents::int n from price_history");
    expect(h.rows).toEqual([{ reason: "cost_change", o: 3099, n: 3299 }]);
  });

  it("pauses the product on a cost jump over 15% and alerts", async () => {
    cj.set([{ vid: "V1", cost: 1000, stock: 300 }, { vid: "V2", cost: 800, stock: 300 }]); // 1200 -> 1400, +16.7%
    const r = await syncSupplierBatch(t.db(), cj);
    expect(r.paused).toBe(1);
    expect(await product()).toMatchObject({ status: "paused", auto_paused_reason: "cost_jump" });
    expect(await variant("A")).toMatchObject({ price: 3499, floor: 3499, is_purchasable: false }); // floor and price untouched
    expect(await variant("B")).toMatchObject({ is_purchasable: false });
    const a = await t.db().query<any>("select kind from alerts");
    expect(a.rows).toEqual([{ kind: "product_paused_cost_jump" }]);
  });

  it("does not resume a cost-jump pause by itself", async () => {
    cj.set([{ vid: "V1", cost: 1000, stock: 300 }, { vid: "V2", cost: 800, stock: 300 }]);
    await syncSupplierBatch(t.db(), cj);
    cj.set([{ vid: "V1", cost: 800, stock: 300 }, { vid: "V2", cost: 800, stock: 300 }]);
    await syncSupplierBatch(t.db(), cj);
    await syncSupplierBatch(t.db(), cj);
    expect(await product()).toMatchObject({ status: "paused", auto_paused_reason: "cost_jump" });
  });

  it("treats low, missing or unreported stock as sold out, then resumes after 2 healthy syncs", async () => {
    cj.set([{ vid: "V1", cost: 800, stock: 10 }, { vid: "V2", cost: 800, stock: null }]);
    await syncSupplierBatch(t.db(), cj);
    expect(await product()).toMatchObject({ status: "paused", auto_paused_reason: "out_of_stock" });
    expect(await variant("A")).toMatchObject({ is_purchasable: false });

    cj.set([{ vid: "V1", cost: 800, stock: 400 }]); // V2 missing from the answer: stays out
    await syncSupplierBatch(t.db(), cj);
    expect((await product()).status).toBe("paused");
    await syncSupplierBatch(t.db(), cj);
    expect(await product()).toMatchObject({ status: "published", auto_paused_reason: null });
    expect(await variant("A")).toMatchObject({ is_purchasable: true });
    expect(await variant("B")).toMatchObject({ is_purchasable: false, stock: 0 });
  });

  it("leaves last_synced_at alone when CJ fails, so the stale rules take over", async () => {
    cj.fail = true;
    const r = await syncSupplierBatch(t.db(), cj);
    expect(r.failed).toBe(1);
    await t.db().query("update product_variants set last_synced_at = now() - interval '2 hours'");
    expect(await variant("A")).toMatchObject({ is_purchasable: false }); // trigger
    const run = await t.db().query<any>("select ok from job_runs where job = 'supplier_sync'");
    expect(run.rows).toEqual([{ ok: true }]);
  });

  it("sweeper clears purchasable on stale variants", async () => {
    await t.db().query("alter table product_variants disable trigger product_variants_stock_gate");
    await t.db().query("update product_variants set last_synced_at = now() - interval '2 hours', is_purchasable = true");
    await t.db().query("alter table product_variants enable trigger product_variants_stock_gate");
    expect(await sweepStaleVariants(t.db())).toBe(2);
  });
});

describe("freight sync", () => {
  let cj: FakeCj;
  beforeEach(async () => {
    const db = t.db();
    await db.query("delete from price_history; delete from product_variants; delete from alerts; delete from products");
    await seedCatalog(db, [{ sku: "A", vid: "V1", costCents: 800, shipCents: 400, priceCents: 3099 }]);
    cj = new FakeCj();
  });

  it("picks the cheapest method within 10 days and reprices to the new landed cost", async () => {
    cj.freight.set("V1", [
      { method: "Cheap but slow", priceCents: 200, daysMin: 15, daysMax: 25 },
      { method: "CJPacket", priceCents: 480, daysMin: 7, daysMax: 10 },
      { method: "Express", priceCents: 1500, daysMin: 3, daysMax: 5 },
    ]);
    await syncFreight(t.db(), cj);
    const { rows } = await t.db().query<any>(
      "select shipping_cost_cents::int ship, ship_days_max, freight_method, price_cents::int price from product_variants",
    );
    expect(rows[0]).toEqual({ ship: 480, ship_days_max: 10, freight_method: "CJPacket", price: 3299 });
  });

  it("pauses the product when no method meets 10 days", async () => {
    cj.freight.set("V1", [{ method: "Slow", priceCents: 200, daysMin: 12, daysMax: 20 }]);
    await syncFreight(t.db(), cj);
    expect(await product()).toMatchObject({ status: "paused", auto_paused_reason: "slow_shipping" });
  });
});
