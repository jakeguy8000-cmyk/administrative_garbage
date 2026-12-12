/**
 * Builds the static storefront into apps/storefront/dist from the live database.
 *   DATABASE_URL=... STORE_CONFIG=store.config.json npm run build -w @ds/storefront
 * Then deploy with: npx wrangler pages deploy apps/storefront/dist
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { PoolDb } from "@ds/core";
import { loadBuildInput } from "./load.js";
import { buildSite, type StoreConfig } from "./site.js";

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, "../dist");
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const store = JSON.parse(await readFile(resolve(process.env.STORE_CONFIG ?? join(here, "../store.config.json")), "utf8")) as StoreConfig;
for (const k of ["name", "url", "apiUrl", "supportEmail", "legalName", "businessAddress"] as const) {
  if (!store[k] || /REPLACE/.test(String(store[k]))) throw new Error(`store config "${k}" is not filled in`);
}

const pool = new pg.Pool({ connectionString: url });
try {
  const site = buildSite(await loadBuildInput(new PoolDb(pool), store));
  await rm(out, { recursive: true, force: true });
  for (const [path, body] of site) {
    const file = join(out, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, body);
  }
  console.log(`built ${site.size} files into ${out}`);
} finally {
  await pool.end();
}
