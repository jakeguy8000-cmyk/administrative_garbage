import { raiseAlert, silentNotifier, type Db, type Notifier } from "@ds/core";
import type { SupplierApi } from "../cj/client.js";
import { applyCjEvent } from "./cjEvents.js";
import { routeOrder } from "./fulfillment.js";
import { applyStripeEvent } from "./stripeEvents.js";

/**
 * Processes stored webhook events that have not been processed yet (oldest first).
 * The HTTP handler calls this right after storing an event; the 5-minute cron calls it
 * again to retry anything that failed. After 10 failed attempts an event alerts Jake.
 */
export async function processInbox(
  db: Db,
  cj: Required<Pick<SupplierApi, "createOrder">>,
  notifier: Notifier = silentNotifier,
  limit = 25,
): Promise<{ processed: number; failed: number }> {
  const { rows } = await db.query<{ provider: string; event_id: string; event_type: string; payload: any; attempts: number }>(
    `select provider, event_id, event_type, payload, attempts from webhook_events
      where processed_at is null and attempts < 10 order by received_at limit $1`,
    [limit],
  );
  let processed = 0;
  let failed = 0;
  for (const e of rows) {
    try {
      let toRoute: string | null = null;
      if (e.provider === "stripe") toRoute = await applyStripeEvent(db, e.payload, notifier);
      else if (e.provider === "cj") await applyCjEvent(db, e.payload);
      await db.query("update webhook_events set processed_at = now(), attempts = attempts + 1, last_error = null where provider = $1 and event_id = $2", [e.provider, e.event_id]);
      processed++;
      if (toRoute) await routeOrder(db, cj, toRoute, notifier);
    } catch (err) {
      failed++;
      await db.query("update webhook_events set attempts = attempts + 1, last_error = $3 where provider = $1 and event_id = $2", [
        e.provider, e.event_id, String(err instanceof Error ? err.message : err).slice(0, 1000),
      ]);
      if (e.attempts + 1 >= 10) {
        await raiseAlert(db, { severity: "critical", kind: "webhook_failed", message: `${e.provider} event ${e.event_type} ${e.event_id} failed 10 times: ${String(err)}` }, notifier);
      }
    }
  }
  return { processed, failed };
}
