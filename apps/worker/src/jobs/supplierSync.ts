import { loadGuardrails, loadSystemState, raiseAlert, runJob, silentNotifier, type Db, type Notifier } from "@ds/core";
import type { SupplierApi } from "../cj/client.js";
import { applyLandedChange, type VariantRow } from "./variantPricing.js";

export interface SyncResult extends Record<string, unknown> {
  products: number;
  failed: number;
  repriced: number;
  paused: number;
  resumed: number;
}

interface ProductRow {
  id: string;
  supplier_id: string;
  supplier_product_id: string;
  title: string;
  status: string;
  auto_paused_reason: string | null;
  healthy_sync_count: number;
  warehouse_country: string | null;
}

/**
 * Loop 2: poll supplier cost and stock for the products synced longest ago (CLAUDE.md section 6).
 * Runs every 15 minutes. A product whose fetch fails keeps its old last_synced_at, so the
 * stale-data rules block its sale until a fetch succeeds.
 */
export async function syncSupplierBatch(db: Db, api: SupplierApi, notifier: Notifier = silentNotifier): Promise<SyncResult> {
  return runJob(db, "supplier_sync", async () => {
    const g = await loadGuardrails(db);
    const state = await loadSystemState(db);
    const res: SyncResult = { products: 0, failed: 0, repriced: 0, paused: 0, resumed: 0 };

    const { rows: products } = await db.query<ProductRow>(
      `select p.id, p.supplier_id, p.supplier_product_id, p.title, p.status, p.auto_paused_reason,
              p.healthy_sync_count, s.warehouse_country
         from products p join suppliers s on s.id = p.supplier_id
        where s.status = 'active' and p.status in ('approved', 'published', 'paused')
        order by p.last_synced_at nulls first, p.id
        limit $1`,
      [g.syncBatchSize],
    );

    const okSuppliers = new Set<string>();
    for (const p of products) {
      res.products++;
      let remote;
      try {
        remote = await api.getProduct(p.supplier_product_id, p.warehouse_country ?? "CN");
      } catch (err) {
        res.failed++;
        await raiseAlert(db, {
          severity: "warning",
          kind: "supplier_sync_error",
          message: `${p.title}: ${err instanceof Error ? err.message : String(err)}`,
          productId: p.id,
        }, notifier);
        continue;
      }
      okSuppliers.add(p.supplier_id);
      const byVid = new Map(remote.variants.map((v) => [v.vid, v]));

      const pauses: string[] = [];
      let pauseReason: string | null = null;
      let anyPurchasable = false;

      await db.tx(async (t) => {
        const { rows: variants } = await t.query<VariantRow & { supplier_stock: number }>(
          `select id, sku, supplier_variant_id, supplier_cost_cents, shipping_cost_cents, price_cents,
                  floor_price_cents, safety_stock, supplier_stock
             from product_variants where product_id = $1 for update`,
          [p.id],
        );
        // A paused product that the system paused for stock can come back; any other pause waits for Jake.
        const mayResume = p.status === "paused" && p.auto_paused_reason === "out_of_stock";
        const sellableNow = p.status === "published";

        for (const v of variants) {
          const r = byVid.get(v.supplier_variant_id);
          // Missing from CJ's answer, or stock not reported: treat as out of stock (fail closed).
          const stock = r?.stock ?? 0;
          const out = await applyLandedChange(
            t,
            v,
            { costCents: r?.costCents ?? Number(v.supplier_cost_cents), shippingCents: Number(v.shipping_cost_cents), stock, reason: "cost_change" },
            g,
            { repricingEnabled: state.repricingEnabled, sellable: sellableNow },
          );
          if (out.kind === "pause") {
            pauses.push(`${v.sku}: ${out.detail}`);
            pauseReason = pauseReason ?? out.reason;
          } else {
            if (out.decision.action === "raise") res.repriced++;
            if (stock > v.safety_stock) anyPurchasable = true;
          }
        }

        if (pauses.length) {
          await t.query(
            `update products set status = case when status in ('published', 'paused') then 'paused'::product_status else status end,
                    auto_paused_reason = $2, healthy_sync_count = 0, last_synced_at = now(), updated_at = now()
              where id = $1`,
            [p.id, pauseReason],
          );
          await t.query("update product_variants set is_purchasable = false where product_id = $1", [p.id]);
        } else if (p.status === "published" && !anyPurchasable) {
          await t.query(
            `update products set status = 'paused', auto_paused_reason = 'out_of_stock', healthy_sync_count = 0,
                    last_synced_at = now(), updated_at = now() where id = $1`,
            [p.id],
          );
        } else if (mayResume && anyPurchasable) {
          const healthy = p.healthy_sync_count + 1;
          if (healthy >= 2) {
            await t.query(
              `update products set status = 'published', auto_paused_reason = null, healthy_sync_count = $2,
                      last_synced_at = now(), updated_at = now() where id = $1`,
              [p.id, healthy],
            );
            await t.query(
              `update product_variants set is_purchasable = (supplier_stock > safety_stock) where product_id = $1`,
              [p.id],
            );
            res.resumed++;
          } else {
            await t.query("update products set healthy_sync_count = $2, last_synced_at = now() where id = $1", [p.id, healthy]);
          }
        } else {
          await t.query(
            "update products set healthy_sync_count = healthy_sync_count + 1, last_synced_at = now() where id = $1",
            [p.id],
          );
        }
      });

      if (pauses.length) {
        res.paused++;
        await raiseAlert(db, {
          severity: "warning",
          kind: `product_paused_${pauseReason}`,
          message: `${p.title} paused. ${pauses.join("; ")}`,
          productId: p.id,
        }, notifier);
      } else if (p.status === "published" && !anyPurchasable) {
        res.paused++;
        await raiseAlert(db, { severity: "info", kind: "product_out_of_stock", message: `${p.title} sold out at the supplier`, productId: p.id });
      }
    }

    if (okSuppliers.size) {
      await db.query("update suppliers set last_sync_at = now() where id = any($1::uuid[])", [[...okSuppliers]]);
    }
    return res;
  });
}

/** Marks any variant with stale supplier data as not purchasable (runs every 5 minutes). */
export async function sweepStaleVariants(db: Db): Promise<number> {
  const r = await db.query(
    `update product_variants set is_purchasable = false
      where is_purchasable
        and (last_synced_at is null
             or last_synced_at < now() - make_interval(mins => (select stale_data_minutes from guardrails)))`,
  );
  return r.rowCount ?? 0;
}
