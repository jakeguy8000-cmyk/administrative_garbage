import pg from "pg";
import { afterAll, beforeAll } from "vitest";
import { PoolDb, type Db } from "../src/db.js";
import { ADMIN_URL, TEMPLATE } from "./global-setup.js";

/** A fresh, migrated database for one test file. */
export function useTestDb(): { db: () => Db; pool: () => pg.Pool } {
  const name = `ds_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  let pool: pg.Pool;
  let db: Db;
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`create database ${name} template ${TEMPLATE}`);
    await admin.end();
    const url = new URL(ADMIN_URL);
    url.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    db = new PoolDb(pool);
  });
  afterAll(async () => {
    await pool.end();
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  });
  return { db: () => db, pool: () => pool };
}

export const SUPPLIER_ID = "00000000-0000-0000-0000-0000000000a1";

/** Seeds an active supplier, one published product and its variants. */
export async function seedCatalog(
  db: Db,
  variants: { sku: string; vid: string; costCents: number; shipCents: number; priceCents: number; stock?: number }[],
  product = { id: "00000000-0000-0000-0000-0000000000b1", pid: "CJ-PID-1", status: "published" },
): Promise<void> {
  await db.query(
    `insert into suppliers (id, name, platform, status) values ($1, 'CJ', 'cjdropshipping', 'active')
     on conflict (id) do nothing`,
    [SUPPLIER_ID],
  );
  await db.query(
    `insert into products (id, supplier_id, supplier_product_id, title, status) values ($1, $2, $3, 'Test product', $4)`,
    [product.id, SUPPLIER_ID, product.pid, product.status],
  );
  for (const v of variants) {
    await db.query(
      `insert into product_variants (product_id, sku, supplier_variant_id, supplier_cost_cents, shipping_cost_cents,
                                     floor_price_cents, price_cents, supplier_stock, last_synced_at, is_purchasable)
       values ($1, $2, $3, $4, $5, $6, $6, $7, now(), true)`,
      [product.id, v.sku, v.vid, v.costCents, v.shipCents, v.priceCents, v.stock ?? 100],
    );
  }
}

export async function setSwitches(db: Db, on: Partial<Record<"trading" | "fulfillment" | "ads", boolean>>) {
  for (const [k, v] of Object.entries(on)) {
    await db.query(`update system_state set ${k}_enabled = $1`, [v]);
  }
}
