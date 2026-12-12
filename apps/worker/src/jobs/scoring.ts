import { evaluateCandidate, floorPrice, roundDownTo99, type AdmissionRules, type Evaluation } from "@ds/pricing";
import { int, loadGuardrails, num, raiseAlert, runJob, silentNotifier, type Db, type Guardrails, type Notifier } from "@ds/core";
import type { CjVariant, FreightQuote, SupplierApi } from "../cj/client.js";

export interface CandidateRequest {
  supplierId: string;
  pid: string;
  /** Median price of the same item at other stores, in cents. Jake or a research step fills this in. */
  competitorMedianCents?: number | null;
  /** 0-1: how well it shows in a short video. */
  contentPotential?: number | null;
  /** 0-100: how many stores already push it. */
  saturationScore?: number | null;
  attributes?: string[];
  category?: string | null;
  expectedReturnRate?: number | null;
  toCountry?: string;
}

const rulesFrom = (g: Guardrails): AdmissionRules => ({
  ...g,
  maxFloorPremium: g.maxFloorPremium,
  minScore: g.minAdmissionScore,
});

/**
 * Pulls a CJ product into the catalog as a `candidate`, with cost, stock and the cheapest
 * freight method that meets max_ship_days. Nothing is sellable until it is scored and published.
 */
export async function importCandidate(db: Db, api: SupplierApi, req: CandidateRequest): Promise<string> {
  const g = await loadGuardrails(db);
  const supplier = (await db.query<{ warehouse_country: string | null }>("select warehouse_country from suppliers where id = $1", [req.supplierId])).rows[0];
  if (!supplier) throw new Error(`supplier ${req.supplierId} does not exist`);
  const from = supplier.warehouse_country ?? "CN";
  const to = req.toCountry ?? "US";
  const p = await api.getProduct(req.pid, from);
  if (!p.variants.length) throw new Error(`CJ product ${req.pid} has no variants`);

  const variants: { v: CjVariant; best: FreightQuote | null }[] = [];
  for (const v of p.variants) {
    const quotes = await api.freightQuote(v.vid, from, to);
    const fast = quotes.filter((q) => q.daysMax <= g.maxShipDays).sort((a, b) => a.priceCents - b.priceCents);
    const best = fast[0] ?? [...quotes].sort((a, b) => a.daysMax - b.daysMax)[0] ?? null;
    variants.push({ v, best });
  }

  return db.tx(async (t) => {
    const prod = await t.query<{ id: string }>(
      `insert into products (supplier_id, supplier_product_id, title, category, status, attributes, competitor_median_cents,
                             content_potential, saturation_score, expected_return_rate)
       values ($1, $2, $3, $4, 'candidate', $5, $6, $7, $8, $9)
       on conflict (supplier_id, supplier_product_id) do update set
         competitor_median_cents = coalesce(excluded.competitor_median_cents, products.competitor_median_cents),
         content_potential = coalesce(excluded.content_potential, products.content_potential),
         saturation_score = coalesce(excluded.saturation_score, products.saturation_score),
         attributes = excluded.attributes, updated_at = now()
       returning id`,
      [req.supplierId, p.pid, p.name.slice(0, 200), req.category ?? null, req.attributes ?? [], req.competitorMedianCents ?? null,
       req.contentPotential ?? null, req.saturationScore ?? null, req.expectedReturnRate ?? null],
    );
    const productId = prod.rows[0]!.id;
    for (const { v, best } of variants) {
      const ship = best?.priceCents ?? 0;
      const floor = floorPrice(v.costCents + ship, g).floorCents;
      // An unsellable variant still gets a row so the rejection is visible; it can never be bought.
      const price = floor ?? 99_999_99;
      await t.query(
        `insert into product_variants (product_id, sku, supplier_variant_id, supplier_cost_cents, shipping_cost_cents, floor_price_cents,
                                       price_cents, supplier_stock, ship_days_min, ship_days_max, freight_method, freight_checked_at,
                                       last_synced_at, is_purchasable)
         values ($1, $2, $3, $4, $5, $6, $6, $7, $8, $9, $10, case when $11 then now() end, now(), false)
         on conflict (sku) do update set supplier_cost_cents = excluded.supplier_cost_cents, shipping_cost_cents = excluded.shipping_cost_cents,
           floor_price_cents = greatest(excluded.floor_price_cents, 0), price_cents = greatest(product_variants.price_cents, excluded.floor_price_cents),
           supplier_stock = excluded.supplier_stock, ship_days_min = excluded.ship_days_min, ship_days_max = excluded.ship_days_max,
           freight_method = excluded.freight_method, freight_checked_at = excluded.freight_checked_at, last_synced_at = now()`,
        [productId, v.sku ?? `CJ-${v.vid}`, v.vid, v.costCents, ship, price, v.stock ?? 0, best?.daysMin ?? null, best?.daysMax ?? null,
         best?.method ?? null, best !== null],
      );
    }
    return productId;
  });
}

interface ScoreRow {
  id: string;
  title: string;
  is_fragile: boolean;
  attributes: string[];
  category: string | null;
  expected_return_rate: string | null;
  saturation_score: string | null;
  competitor_median_cents: string | null;
  content_potential: string | null;
  supplier_status: string;
  on_time_rate: string | null;
  defect_rate: string | null;
}

interface VariantScoreRow {
  id: string;
  landed_cost_cents: string;
  ship_days_max: number | null;
  supplier_stock: number;
  safety_stock: number;
}

/** Evaluates a product on its worst variant: highest landed cost, slowest shipping, lowest stock. */
async function evaluateProduct(db: Db, p: ScoreRow, rules: AdmissionRules): Promise<{ ev: Evaluation; variants: VariantScoreRow[] }> {
  const variants = (await db.query<VariantScoreRow>(
    "select id, landed_cost_cents, ship_days_max, supplier_stock, safety_stock from product_variants where product_id = $1",
    [p.id],
  )).rows;
  const nn = (v: string | null) => (v === null ? null : num(v));
  const base = {
    competitorMedianCents: p.competitor_median_cents === null ? null : int(p.competitor_median_cents),
    attributes: [...(p.attributes ?? []), ...(p.category ? [p.category] : [])],
    isFragile: p.is_fragile,
    expectedReturnRate: nn(p.expected_return_rate),
    supplierStatus: p.supplier_status,
    saturationScore: nn(p.saturation_score),
    supplierOnTimeRate: nn(p.on_time_rate),
    supplierDefectRate: nn(p.defect_rate),
    contentPotential: nn(p.content_potential),
  };
  if (!variants.length) {
    return { ev: { decision: "rejected", reasons: ["no variants"], score: 0, breakdown: null, priceCents: null, floorCents: null, netMarginBp: null }, variants };
  }
  const ship = variants.map((v) => v.ship_days_max);
  const ev = evaluateCandidate(
    {
      ...base,
      landedCents: Math.max(...variants.map((v) => int(v.landed_cost_cents))),
      shipDaysMax: ship.some((d) => d === null) ? null : Math.max(...(ship as number[])),
      supplierStock: Math.min(...variants.map((v) => v.supplier_stock)),
      safetyStock: Math.max(...variants.map((v) => v.safety_stock)),
    },
    rules,
  );
  return { ev, variants };
}

const PRODUCT_SELECT = `select p.id, p.title, p.is_fragile, p.attributes, p.category, p.expected_return_rate, p.saturation_score,
        p.competitor_median_cents, p.content_potential, s.status supplier_status, s.on_time_rate, s.defect_rate
   from products p join suppliers s on s.id = p.supplier_id`;

/** Scores every unscored candidate (loop 1). Approved products are published by publishApproved. */
export async function scoreCandidates(db: Db, notifier: Notifier = silentNotifier): Promise<{ approved: number; rejected: number }> {
  return runJob(db, "score_candidates", async () => {
    const rules = rulesFrom(await loadGuardrails(db));
    const out = { approved: 0, rejected: 0 };
    const { rows } = await db.query<ScoreRow>(`${PRODUCT_SELECT} where p.status = 'candidate' order by p.created_at limit 25`);
    for (const p of rows) {
      const { ev } = await evaluateProduct(db, p, rules);
      await db.query(
        `update products set status = $2, score = $3, score_breakdown = $4, rejection_reasons = $5, scored_at = now(), updated_at = now()
          where id = $1 and status = 'candidate'`,
        [p.id, ev.decision, ev.score, JSON.stringify(ev.breakdown ?? {}), ev.reasons],
      );
      out[ev.decision]++;
      if (ev.decision === "approved") {
        await raiseAlert(db, { severity: "info", kind: "product_approved", message: `${p.title} scored ${ev.score.toFixed(1)}`, productId: p.id }, notifier);
      }
    }
    return out;
  });
}

/**
 * Publishes approved products, only if every admission rule still holds now (CLAUDE.md section 5)
 * and every variant has a fresh freight quote. Launch prices sit at the .99 under the competitor
 * median, never below the variant's own floor.
 */
export async function publishApproved(db: Db, notifier: Notifier = silentNotifier): Promise<{ published: number; rejected: number }> {
  return runJob(db, "publish_approved", async () => {
    const g = await loadGuardrails(db);
    const rules = rulesFrom(g);
    const out = { published: 0, rejected: 0 };
    const { rows } = await db.query<ScoreRow>(`${PRODUCT_SELECT} where p.status = 'approved' order by p.score desc nulls last limit 10`);
    for (const p of rows) {
      const { ev, variants } = await evaluateProduct(db, p, rules);
      if (ev.decision !== "approved") {
        await db.query("update products set status = 'rejected', rejection_reasons = $2, updated_at = now() where id = $1", [p.id, ev.reasons]);
        await raiseAlert(db, { severity: "warning", kind: "publish_blocked", message: `${p.title} no longer passes admission: ${ev.reasons.join("; ")}`, productId: p.id }, notifier);
        out.rejected++;
        continue;
      }
      await db.tx(async (t) => {
        for (const v of variants) {
          const floor = floorPrice(int(v.landed_cost_cents), g).floorCents!;
          const median = p.competitor_median_cents === null ? null : int(p.competitor_median_cents);
          const price = median === null ? floor : Math.max(floor, roundDownTo99(median));
          await t.query(
            `insert into price_history (variant_id, old_price_cents, new_price_cents, old_landed_cents, new_landed_cents, floor_price_cents, reason)
             select id, price_cents, $3, landed_cost_cents, landed_cost_cents, $2, 'initial' from product_variants where id = $1`,
            [v.id, floor, price],
          );
          // The stock gate trigger still refuses is_purchasable when stock is at or under safety stock.
          await t.query(
            "update product_variants set floor_price_cents = $2, price_cents = $3, is_purchasable = true, updated_at = now() where id = $1",
            [v.id, floor, price],
          );
        }
        await t.query(
          `update products set status = 'published', published_at = coalesce(published_at, now()), slug = coalesce(slug, $2), updated_at = now() where id = $1`,
          [p.id, `${p.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60)}-${p.id.slice(0, 6)}`],
        );
      });
      out.published++;
      await raiseAlert(db, { severity: "info", kind: "product_published", message: `${p.title} is live at score ${ev.score.toFixed(1)}`, productId: p.id }, notifier);
    }
    return out;
  });
}
