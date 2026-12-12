import type { Db } from "./db.js";

export interface Migration {
  name: string;
  sql: string;
}

/** Applies migrations in name order, each in its own transaction, once. */
export async function migrate(db: Db, migrations: Migration[]): Promise<string[]> {
  await db.query(
    `create table if not exists schema_migrations (
       name text primary key,
       applied_at timestamptz not null default now()
     )`,
  );
  const done = new Set(
    (await db.query<{ name: string }>("select name from schema_migrations")).rows.map((r) => r.name),
  );
  const applied: string[] = [];
  for (const m of [...migrations].sort((a, b) => a.name.localeCompare(b.name))) {
    if (done.has(m.name)) continue;
    await db.tx(async (t) => {
      await t.query(m.sql);
      await t.query("insert into schema_migrations (name) values ($1)", [m.name]);
    });
    applied.push(m.name);
  }
  return applied;
}
