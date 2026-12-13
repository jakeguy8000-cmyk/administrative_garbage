/**
 * Adds a CJ product as a candidate. The 15-minute job scores it and publishes it if it passes.
 *
 *   DATABASE_URL=... CJ_API_KEY=... npm run candidate -- <cj-pid> --supplier <uuid> --competitor 34.99 \
 *     [--content 0.8] [--saturation 30] [--attrs battery,branded] [--category "desk lamps"]
 *
 * --competitor is the median price of the same item at other stores, in dollars. Without it the
 * product is rejected: demand at our floor price would be a guess.
 */
import pg from "pg";
import { PoolDb } from "@ds/core";
import { CjClient, MemoryTokenStore } from "./cj/client.js";
import { importCandidate } from "./jobs/scoring.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const num = (v: string | undefined) => (v === undefined ? null : Number(v));

const pid = process.argv[2];
if (!pid || pid.startsWith("--")) {
  console.error("usage: npm run candidate -- <cj-pid> --competitor <dollars> [--supplier <uuid>] [--content 0-1] [--saturation 0-100] [--attrs a,b] [--category text]");
  process.exit(2);
}
const { DATABASE_URL, CJ_API_KEY } = process.env;
if (!DATABASE_URL || !CJ_API_KEY) throw new Error("DATABASE_URL and CJ_API_KEY are required");

const competitor = num(arg("competitor"));
const pool = new pg.Pool({ connectionString: DATABASE_URL });
try {
  // Without --supplier, use the one active CJ supplier (added with /onboard_cj in Telegram).
  let supplierId = arg("supplier");
  if (!supplierId) {
    const { rows } = await pool.query<{ id: string }>("select id from suppliers where platform = 'cjdropshipping' and status = 'active'");
    if (rows.length !== 1) {
      throw new Error(rows.length ? "more than one active CJ supplier: pass --supplier <uuid>" : "no active CJ supplier: send /onboard_cj in Telegram and approve it first");
    }
    supplierId = rows[0]!.id;
  }
  const id = await importCandidate(new PoolDb(pool), new CjClient({ apiKey: CJ_API_KEY, tokens: new MemoryTokenStore() }), {
    supplierId,
    pid,
    competitorMedianCents: competitor === null ? null : Math.round(competitor * 100),
    contentPotential: num(arg("content")),
    saturationScore: num(arg("saturation")),
    attributes: (arg("attrs") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    category: arg("category") ?? null,
  });
  console.log(`added candidate ${id}; it is scored on the next 15-minute run`);
} finally {
  await pool.end();
}
