import pg from "pg";
import { PoolDb } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { loadMigrations } from "../src/migrations-fs.js";

/**
 * Builds a template database once per run; each test file clones it.
 * Point TEST_DATABASE_URL at a Postgres 16 server (default: local socket on port 5499).
 */
export const ADMIN_URL = process.env.TEST_DATABASE_URL ?? "postgresql://postgres@localhost:5499/postgres?host=/tmp";
export const TEMPLATE = "ds_test_template";

export default async function setup() {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`drop database if exists ${TEMPLATE} with (force)`);
  await admin.query(`create database ${TEMPLATE}`);
  await admin.end();

  const url = new URL(ADMIN_URL);
  url.pathname = `/${TEMPLATE}`;
  const pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(new PoolDb(pool), loadMigrations());
  await pool.end();
}
