import type { Db } from "@ds/core";
import { verifyCjSignature } from "../http/signature.js";
import type { StoredEvent } from "./stripeEvents.js";

/** Verifies and stores a CJ webhook. CJ must get a 200 within 3 seconds and never retries. */
export async function receiveCjEvent(db: Db, rawBody: string, sign: string | null, openId: string): Promise<{ isNew: boolean; event: StoredEvent } | null> {
  if (!(await verifyCjSignature(rawBody, sign, openId))) return null;
  const msg = JSON.parse(rawBody);
  const id = String(msg.messageId ?? `${msg.type}-${msg.messageType}-${Date.now()}`);
  const type = `${msg.type ?? "UNKNOWN"}.${msg.messageType ?? ""}`;
  const ins = await db.query(
    `insert into webhook_events (provider, event_id, event_type, payload) values ('cj', $1, $2, $3)
     on conflict (provider, event_id) do nothing`,
    [id, type, rawBody],
  );
  return { isNew: (ins.rowCount ?? 0) > 0, event: { provider: "cj", event_id: id, event_type: type, payload: msg } };
}

/**
 * Applies a CJ message. ORDER carries `trackNumber`; LOGISTIC carries `trackingNumber`,
 * `trackingProvider` and a numeric `trackingStatus` (per CJ's webhook docs). Tracking-status
 * codes are stored as-is: their meanings are not mapped to "delivered" until verified.
 */
export async function applyCjEvent(db: Db, msg: any): Promise<void> {
  const p = msg?.params ?? {};
  switch (msg?.type) {
    case "ORDER": {
      const ours = p.orderNumber ? String(p.orderNumber) : null;
      if (!ours || !/^[0-9a-f-]{36}$/i.test(ours)) return;
      await db.query(
        `update orders set
            supplier_order_id = coalesce(supplier_order_id, $2),
            tracking_number = coalesce($3, tracking_number),
            shipped_at = case when $3 is not null and shipped_at is null then now() else shipped_at end,
            status = case when $3 is not null and status = 'placed' then 'shipped'::order_status else status end,
            updated_at = now()
          where id = $1`,
        [ours, p.cjOrderId ? String(p.cjOrderId) : null, p.trackNumber ? String(p.trackNumber) : null],
      );
      return;
    }
    case "LOGISTIC": {
      if (!p.orderId || !p.trackingNumber) return;
      await db.query(
        `update orders set
            tracking_number = $2, carrier = coalesce($3, carrier), tracking_status = $4,
            shipped_at = coalesce(shipped_at, now()),
            status = case when status = 'placed' then 'shipped'::order_status else status end,
            updated_at = now()
          where supplier_order_id = $1`,
        [String(p.orderId), String(p.trackingNumber), p.trackingProvider ? String(p.trackingProvider) : null,
         Number.isFinite(Number(p.trackingStatus)) ? Number(p.trackingStatus) : null],
      );
      return;
    }
    case "STOCK":
    case "PRODUCT":
    case "VARIANT": {
      // Move the product to the front of the next sync rather than trusting the push payload.
      const pid = p.pid ?? p.productId ?? null;
      if (pid) await db.query("update products set last_synced_at = null where supplier_product_id = $1", [String(pid)]);
      return;
    }
    default:
      return;
  }
}
