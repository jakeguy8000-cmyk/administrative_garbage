import type { Db } from "./db.js";

export type ApprovalAction =
  | "refund"
  | "scale_ad_budget"
  | "onboard_supplier"
  | "raise_cap"
  | "change_guardrail"
  | "publish_override"
  | "release_held_order";

/** Creates a pending approval. Sending it to Telegram with buttons is Phase 4. */
export async function requestApproval(
  db: Db,
  action: ApprovalAction,
  payload: Record<string, unknown>,
  reason: string,
  amountCents: number | null = null,
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "insert into approvals (action, payload, amount_cents, reason) values ($1, $2, $3, $4) returning id",
    [action, JSON.stringify(payload), amountCents, reason],
  );
  return rows[0]!.id;
}

/** Records Jake's decision. An approval past its expiry can no longer be approved. */
export async function decideApproval(db: Db, id: string, approve: boolean, by: string): Promise<boolean> {
  const r = await db.query(
    `update approvals set status = $2, decided_by = $3, decided_at = now()
      where id = $1 and status = 'pending' and expires_at > now()`,
    [id, approve ? "approved" : "rejected", by],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Expired approvals count as rejected (fail closed). */
export async function expireApprovals(db: Db): Promise<number> {
  const r = await db.query("update approvals set status = 'expired' where status = 'pending' and expires_at <= now()");
  return r.rowCount ?? 0;
}
