import { int, intOrNull, loadGuardrails, type Db } from "@ds/core";
import type { BuildInput, CatalogProduct, StoreConfig } from "./site.js";

/**
 * Reads what the storefront shows. Published products are listed; paused ones stay up as
 * "sold out" so their links and search ranking survive. A variant shows as available only if
 * checkout would accept it (the same stock and freight checks as the API).
 */
export async function loadBuildInput(db: Db, store: StoreConfig, builtAt = new Date()): Promise<BuildInput> {
  const g = await loadGuardrails(db);
  const { rows } = await db.query<{
    id: string; slug: string | null; title: string; category: string | null; status: string; content: any; seo: any;
    sku: string; options: Record<string, string>; price_cents: string; compare_at_price_cents: string | null; landed_cost_cents: string;
    is_purchasable: boolean; supplier_stock: number; safety_stock: number; ship_days_min: number | null; ship_days_max: number | null;
    freight_checked_at: Date | null;
  }>(
    `select p.id, p.slug, p.title, p.category, p.status, p.content, p.seo,
            v.sku, v.options, v.price_cents, v.compare_at_price_cents, v.landed_cost_cents, v.is_purchasable,
            v.supplier_stock, v.safety_stock, v.ship_days_min, v.ship_days_max, v.freight_checked_at
       from products p join product_variants v on v.product_id = p.id
      where p.status in ('published', 'paused')
      order by p.published_at nulls last, p.id, v.price_cents, v.sku`,
  );
  const byId = new Map<string, CatalogProduct>();
  for (const r of rows) {
    let p = byId.get(r.id);
    if (!p) {
      p = { id: r.id, slug: r.slug, title: r.title, category: r.category, content: r.content ?? {}, seo: r.seo ?? {}, variants: [] };
      byId.set(r.id, p);
    }
    p.variants.push({
      sku: r.sku,
      options: r.options ?? {},
      priceCents: int(r.price_cents),
      compareAtCents: intOrNull(r.compare_at_price_cents),
      landedCents: int(r.landed_cost_cents),
      available:
        r.status === "published" && r.is_purchasable && r.supplier_stock - 1 >= r.safety_stock &&
        r.freight_checked_at !== null && r.ship_days_max !== null,
      shipDaysMin: r.ship_days_min ?? r.ship_days_max,
      shipDaysMax: r.ship_days_max,
    });
  }
  return {
    store,
    products: [...byId.values()],
    handlingDays: g.handlingDays,
    promiseShipDays: g.promiseShipDays,
    bundleTiers: g.bundleTiers,
    rules: g,
    builtAt,
  };
}
