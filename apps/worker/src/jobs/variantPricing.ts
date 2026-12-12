import { decideReprice, type RepriceDecision } from "@ds/pricing";
import { int, type Db, type Guardrails } from "@ds/core";

export interface VariantRow {
  id: string;
  sku: string;
  supplier_variant_id: string;
  supplier_cost_cents: string;
  shipping_cost_cents: string;
  price_cents: string;
  floor_price_cents: string;
  safety_stock: number;
}

export interface LandedChange {
  costCents: number;
  shippingCents: number;
  stock: number;
  /** Extra columns to set (freight fields). */
  extra?: Record<string, unknown>;
  reason: "cost_change" | "shipping_change" | "sync";
}

export type ApplyOutcome =
  | { kind: "ok"; decision: RepriceDecision }
  | { kind: "pause"; reason: "cost_jump" | "unsellable" | "repricing_off"; detail: string };

/**
 * Applies a supplier cost, shipping or stock update to one variant inside a transaction.
 * The pricing package decides; the database's margin lock is the backstop.
 * `sellable` says whether the product may be bought at all (published and not paused).
 */
export async function applyLandedChange(
  t: Db,
  v: VariantRow,
  change: LandedChange,
  g: Guardrails,
  opts: { repricingEnabled: boolean; sellable: boolean },
): Promise<ApplyOutcome> {
  const oldCost = int(v.supplier_cost_cents);
  const oldShip = int(v.shipping_cost_cents);
  const oldLanded = oldCost + oldShip;
  const newLanded = change.costCents + change.shippingCents;
  const price = int(v.price_cents);

  const hist = await t.query<{ low: string | null }>(
    `select least(min(old_landed_cents), min(new_landed_cents)) low from price_history
      where variant_id = $1 and changed_at >= now() - interval '24 hours'`,
    [v.id],
  );
  const histLow = hist.rows[0]?.low == null ? null : int(hist.rows[0].low);
  const landed24hAgo = histLow === null ? oldLanded : Math.min(histLow, oldLanded);

  const decision = decideReprice({ currentPriceCents: price, newLandedCents: newLanded, landed24hAgoCents: landed24hAgo }, g);

  let outcome: ApplyOutcome;
  let newPrice = price;
  let newFloor = int(v.floor_price_cents);

  if (decision.action === "pause") {
    outcome = {
      kind: "pause",
      reason: decision.reason,
      detail:
        decision.reason === "cost_jump"
          ? `landed cost rose ${(decision.jumpBp! / 100).toFixed(1)}% in 24h ($${(landed24hAgo / 100).toFixed(2)} to $${(newLanded / 100).toFixed(2)})`
          : `no price can meet the net margin at landed $${(newLanded / 100).toFixed(2)}`,
    };
  } else if (decision.action === "raise" && !opts.repricingEnabled) {
    outcome = { kind: "pause", reason: "repricing_off", detail: `price is under the new floor and repricing is off` };
  } else {
    newFloor = decision.floorCents;
    newPrice = decision.priceCents;
    outcome = { kind: "ok", decision };
  }

  // On a pause the floor and price stay as they were and the variant cannot be bought,
  // so the margin lock still holds against the old numbers until Jake reviews it.
  const purchasable = opts.sellable && outcome.kind === "ok" && change.stock > v.safety_stock;
  const extraCols = Object.keys(change.extra ?? {});
  const extraSql = extraCols.map((c, i) => `, ${c} = $${9 + i}`).join("");
  await t.query(
    `update product_variants
        set supplier_cost_cents = $2, shipping_cost_cents = $3, supplier_stock = $4,
            floor_price_cents = $5, price_cents = $6, is_purchasable = $7, last_synced_at = $8 ${extraSql}
      where id = $1`,
    [v.id, change.costCents, change.shippingCents, change.stock, newFloor, newPrice, purchasable, new Date(), ...Object.values(change.extra ?? {})],
  );

  if (newLanded !== oldLanded || newPrice !== price) {
    await t.query(
      `insert into price_history (variant_id, old_price_cents, new_price_cents, old_landed_cents, new_landed_cents, floor_price_cents, reason)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [v.id, price, newPrice, oldLanded, newLanded, newFloor, newLanded !== oldLanded ? change.reason : "sync"],
    );
  }
  return outcome;
}
