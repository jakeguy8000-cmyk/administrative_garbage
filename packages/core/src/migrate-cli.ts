import pg from "pg";
import { PoolDb } from "./db.js";
import { migrate } from "./migrate.js";
import { loadMigrations } from "./migrations-fs.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("Set DATABASE_URL to the Postgres connection string.");
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url });
try {
  const applied = await migrate(new PoolDb(pool), loadMigrations());
  console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Database is up to date.");
} finally {
  await pool.end();
}
