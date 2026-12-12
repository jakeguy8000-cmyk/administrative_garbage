import { describe, expect, it } from "vitest";
import { migrate } from "../src/migrate.js";
import { loadMigrations } from "../src/migrations-fs.js";
import { useTestDb } from "./helpers.js";

const t = useTestDb();

describe("migrations", () => {
  it("are recorded and never applied twice", async () => {
    expect(await migrate(t.db(), loadMigrations())).toEqual([]);
    const { rows } = await t.db().query<{ name: string }>("select name from schema_migrations order by name");
    expect(rows.map((r) => r.name)).toEqual(["0001_init.sql", "0002_phase2.sql", "0003_phase3.sql", "0004_phase4.sql"]);
  });

  it("keep the database-level margin lock", async () => {
    await expect(
      t.db().query("update guardrails set min_net_margin = 0.7"), // above gross: refused by a check
    ).rejects.toThrow();
  });
});
