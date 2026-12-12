import { beforeEach, describe, expect, it } from "vitest";
import vm from "node:vm";
import { loadBuildInput } from "../src/load.js";
import { buildSite, type BuildInput, type CatalogProduct, type StoreConfig } from "../src/site.js";
import { seedCatalog, useTestDb } from "../../../packages/core/test/helpers.js";

const store: StoreConfig = {
  name: "Test Store",
  url: "https://shop.test",
  apiUrl: "https://api.test",
  supportEmail: "help@shop.test",
  legalName: "Test LLC",
  businessAddress: "1 Main St, Austin, TX 78701",
  returnDays: 30,
  currency: "USD",
};

const rules = { minGrossMargin: 0.6, minNetMargin: 0.3, paymentFeePct: 0.029, paymentFeeFixedCents: 30, refundReservePct: 0.03, chargebackReservePct: 0.01, plannedCacPct: 0 };

function product(over: Partial<CatalogProduct> = {}): CatalogProduct {
  return {
    id: "00000000-0000-0000-0000-0000000000b1",
    slug: "desk-lamp",
    title: "Desk Lamp",
    category: null,
    content: { description: "A lamp.", images: ["https://img.test/1.jpg", "javascript:alert(1)"], faq: [{ q: "Is it bright?", a: "Yes." }] },
    seo: {},
    variants: [
      { sku: "L-BLK", options: { color: "Black" }, priceCents: 4999, compareAtCents: null, landedCents: 1600, available: true, shipDaysMin: 6, shipDaysMax: 10 },
      { sku: "L-WHT", options: { color: "White" }, priceCents: 4999, compareAtCents: null, landedCents: 1600, available: false, shipDaysMin: 6, shipDaysMax: 10 },
    ],
    ...over,
  };
}

function input(products: CatalogProduct[]): BuildInput {
  return { store, products, handlingDays: 2, promiseShipDays: 14, bundleTiers: [{ qty: 2, pctOff: 0.1 }, { qty: 3, pctOff: 0.15 }], rules, builtAt: new Date("2026-12-12T00:00:00Z") };
}

describe("storefront build", () => {
  it("writes every page, asset and the sitemap", () => {
    const site = buildSite(input([product()]));
    for (const p of ["index.html", "p/desk-lamp/index.html", "cart/index.html", "thanks/index.html", "track/index.html", "support/index.html",
      "policies/shipping/index.html", "policies/returns/index.html", "policies/privacy/index.html", "policies/terms/index.html",
      "assets/app.js", "assets/site.css", "assets/catalog.json", "sitemap.xml", "robots.txt", "_headers"]) {
      expect(site.has(p), p).toBe(true);
    }
    expect(site.get("sitemap.xml")).toContain("https://shop.test/p/desk-lamp/");
    expect(site.get("sitemap.xml")).not.toContain("/cart/");
  });

  it("escapes catalog text and drops unsafe image URLs", () => {
    const evil = product({ title: `<script>alert("x")</script>`, content: { description: `</script><img src=x onerror=alert(1)>`, images: ["javascript:alert(1)"] } });
    const html = buildSite(input([evil])).get("p/desk-lamp/index.html")!;
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("javascript:");
    // JSON-LD cannot be broken out of either.
    const ld = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1]!;
    expect(ld).not.toContain("</script");
    expect(JSON.parse(ld).name).toBe(`<script>alert("x")</script>`);
  });

  it("shows the real delivery window and refund promise", () => {
    const html = buildSite(input([product()])).get("p/desk-lamp/index.html")!;
    expect(html).toContain('data-min="8" data-max="12"'); // 2 handling + 6..10 transit
    expect(html).toContain("within 14 days");
    expect(html).toContain("full refund");
  });

  it("makes no claims it cannot back", () => {
    const site = buildSite(input([product()]));
    const html = [...site.values()].join("\n");
    expect(html).not.toMatch(/aggregateRating|"review"|countdown|only \d+ left|hurry/i);
    expect(site.get("p/desk-lamp/index.html")).not.toContain('class="compare"'); // no invented "was" price
    const withCompare = buildSite(input([product({ variants: [{ ...product().variants[0]!, compareAtCents: 5999 }] })]));
    expect(withCompare.get("p/desk-lamp/index.html")).toContain("$59.99");
  });

  it("offers only bundle tiers that keep the margin lock", () => {
    const ok = buildSite(input([product()]));
    expect(ok.get("p/desk-lamp/index.html")).toContain("save 15%");
    const catalog = JSON.parse(ok.get("assets/catalog.json")!);
    expect(catalog["L-BLK"].tiers).toEqual([{ qty: 2, unit: 4499 }, { qty: 3, unit: 4249 }]);
    // Landed $19.00 on $49.99: 15% off would drop gross margin under 60%.
    const thin = buildSite(input([product({ variants: [{ ...product().variants[0]!, landedCents: 1900 }] })]));
    const t = JSON.parse(thin.get("assets/catalog.json")!)["L-BLK"].tiers;
    expect(t.map((x: { qty: number }) => x.qty)).not.toContain(3);
    expect(thin.get("p/desk-lamp/index.html")).not.toContain("save 15%");
  });

  it("marks sold-out products and offers the waitlist", () => {
    const p = product({ variants: product().variants.map((v) => ({ ...v, available: false })) });
    const html = buildSite(input([p])).get("p/desk-lamp/index.html")!;
    expect(html).toContain("Sold out right now");
    expect(html).toContain("data-waitlist");
    expect(html).toContain("https://schema.org/SoldOut");
  });

  it("ships browser code that parses", () => {
    const js = buildSite(input([product()])).get("assets/app.js")!;
    expect(() => new vm.Script(js)).not.toThrow();
  });
});

describe("storefront loader", () => {
  const t = useTestDb();
  beforeEach(async () => {
    await t.db().query("delete from product_variants");
    await t.db().query("delete from products");
    await seedCatalog(t.db(), [
      { sku: "A", vid: "VA", costCents: 1200, shipCents: 400, priceCents: 4999 },
      { sku: "B", vid: "VB", costCents: 1200, shipCents: 400, priceCents: 4999 },
      { sku: "C", vid: "VC", costCents: 1200, shipCents: 400, priceCents: 4999, stock: 10 },
    ]);
    await t.db().query("update product_variants set ship_days_min = 6, ship_days_max = 10, freight_checked_at = now() where sku <> 'B'");
  });

  it("shows a variant as available only when checkout would accept it", async () => {
    const inp = await loadBuildInput(t.db(), store);
    const v = Object.fromEntries(inp.products[0]!.variants.map((x) => [x.sku, x.available]));
    expect(v).toEqual({ A: true, B: false, C: false }); // B: no freight quote yet; C: under safety stock
    expect(inp.handlingDays).toBe(2);
    expect(inp.promiseShipDays).toBe(14);
  });

  it("leaves candidates off the site", async () => {
    await t.db().query("update products set status = 'candidate'");
    expect((await loadBuildInput(t.db(), store)).products).toHaveLength(0);
  });
});
