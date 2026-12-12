import { loadGuardrails, loadSystemState, raiseAlert, runJob, silentNotifier, type Db, type Notifier } from "@ds/core";
import type { SupplierApi } from "../cj/client.js";
import { applyLandedChange, type VariantRow } from "./variantPricing.js";

interface Row extends VariantRow {
  product_id: string;
  title: string;
  status: string;
  supplier_stock: number;
  warehouse_country: string | null;
}

/**
 * Refreshes supplier shipping cost and delivery time once a day per variant. Picks the cheapest
 * method that meets max_ship_days; if none does, the product is paused for slow shipping.
 */
export async function syncFreight(
  db: Db,
  api: SupplierApi,
  opts: { toCountry?: string; notifier?: Notifier } = {},
): Promise<Record<string, number>> {
  const toCountry = opts.toCountry ?? "US";
  const notifier = opts.notifier ?? silentNotifier;
  return runJob(db, "freight_sync", async () => {
    const g = await loadGuardrails(db);
    const state = await loadSystemState(db);
    const out = { variants: 0, failed: 0, slow: 0, repriced: 0 };
    const { rows } = await db.query<Row>(
      `select v.id, v.sku, v.supplier_variant_id, v.supplier_cost_cents, v.shipping_cost_cents, v.price_cents,
              v.floor_price_cents, v.safety_stock, v.supplier_stock, p.id product_id, p.title, p.status, s.warehouse_country
         from product_variants v join products p on p.id = v.product_id join suppliers s on s.id = p.supplier_id
        where s.status = 'active' and p.status in ('approved', 'published', 'paused')
          and (v.freight_checked_at is null or v.freight_checked_at < now() - make_interval(hours => $1))
        order by v.freight_checked_at nulls first
        limit $2`,
      [g.freightRefreshHours, g.syncBatchSize],
    );

    for (const v of rows) {
      out.variants++;
      let quotes;
      try {
        quotes = await api.freightQuote(v.supplier_variant_id, v.warehouse_country ?? "CN", toCountry);
      } catch (err) {
        out.failed++;
        await raiseAlert(db, { severity: "warning", kind: "freight_sync_error", message: `${v.sku}: ${String(err)}`, productId: v.product_id }, notifier);
        continue;
      }
      const ok = quotes.filter((q) => q.daysMax <= g.maxShipDays).sort((a, b) => a.priceCents - b.priceCents);
      const best = ok[0];
      if (!best) {
        out.slow++;
        const fastest = [...quotes].sort((a, b) => a.daysMax - b.daysMax)[0];
        await db.tx(async (t) => {
          await t.query(
            `update product_variants set is_purchasable = false, freight_checked_at = now(),
                    ship_days_min = $2, ship_days_max = $3 where id = $1`,
            [v.id, fastest?.daysMin ?? null, fastest?.daysMax ?? null],
          );
          await t.query(
            `update products set status = case when status = 'published' then 'paused'::product_status else status end,
                    auto_paused_reason = 'slow_shipping', updated_at = now() where id = $1`,
            [v.product_id],
          );
        });
        await raiseAlert(db, {
          severity: "warning",
          kind: "product_paused_slow_shipping",
          message: `${v.title} (${v.sku}): no shipping method to ${toCountry} within ${g.maxShipDays} days` +
            (fastest ? `; fastest is ${fastest.daysMax} days` : "; no quotes"),
          productId: v.product_id,
        }, notifier);
        continue;
      }
      await db.tx(async (t) => {
        const r = await applyLandedChange(
          t,
          v,
          {
            costCents: Number(v.supplier_cost_cents),
            shippingCents: best.priceCents,
            stock: v.supplier_stock,
            reason: "shipping_change",
            extra: { ship_days_min: best.daysMin, ship_days_max: best.daysMax, freight_method: best.method, freight_checked_at: new Date() },
          },
          g,
          { repricingEnabled: state.repricingEnabled, sellable: v.status === "published" },
        );
        if (r.kind === "ok" && r.decision.action === "raise") out.repriced++;
        if (r.kind === "pause") {
          await t.query(
            `update products set status = case when status = 'published' then 'paused'::product_status else status end,
                    auto_paused_reason = $2 where id = $1`,
            [v.product_id, r.reason],
          );
          await raiseAlert(t, { severity: "warning", kind: `product_paused_${r.reason}`, message: `${v.title} (${v.sku}): ${r.detail}`, productId: v.product_id }, notifier);
        }
      });
    }
    return out;
  });
}
