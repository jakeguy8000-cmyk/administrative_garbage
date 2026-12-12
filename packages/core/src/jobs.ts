import type { Db } from "./db.js";

/** Wraps a scheduled job: records start, finish, outcome and a detail object in job_runs. */
export async function runJob<T extends Record<string, unknown>>(db: Db, job: string, fn: () => Promise<T>): Promise<T> {
  const { rows } = await db.query<{ id: string }>("insert into job_runs (job) values ($1) returning id", [job]);
  const id = rows[0]!.id;
  try {
    const detail = await fn();
    await db.query("update job_runs set finished_at = now(), ok = true, detail = $2 where id = $1", [id, JSON.stringify(detail)]);
    return detail;
  } catch (err) {
    await db.query("update job_runs set finished_at = now(), ok = false, detail = $2 where id = $1", [
      id,
      JSON.stringify({ error: String(err instanceof Error ? err.message : err) }),
    ]);
    throw err;
  }
}
