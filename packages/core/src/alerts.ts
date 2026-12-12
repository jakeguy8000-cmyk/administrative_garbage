import type { Db } from "./db.js";

export type Severity = "info" | "warning" | "critical";

/** Delivers an alert to Jake (Telegram in production, an array in tests). */
export interface Notifier {
  send(severity: Severity, message: string): Promise<void>;
}

export const silentNotifier: Notifier = { send: async () => undefined };

export interface AlertInput {
  severity: Severity;
  kind: string;
  message: string;
  productId?: string | null;
  orderId?: string | null;
}

/** Records an alert. Delivery failures never block the caller: the row is the source of truth. */
export async function raiseAlert(db: Db, a: AlertInput, notifier: Notifier = silentNotifier): Promise<void> {
  await db.query(
    "insert into alerts (severity, kind, message, product_id, order_id) values ($1, $2, $3, $4, $5)",
    [a.severity, a.kind, a.message, a.productId ?? null, a.orderId ?? null],
  );
  if (a.severity !== "info") {
    await notifier.send(a.severity, `[${a.kind}] ${a.message}`).catch(() => undefined);
  }
}

/** Minimal Telegram Bot API notifier. */
export function telegramNotifier(botToken: string, chatId: string, fetchFn: typeof fetch = fetch): Notifier {
  return {
    async send(severity, message) {
      const icon = severity === "critical" ? "CRITICAL" : "WARNING";
      const res = await fetchFn(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: `${icon}: ${message}` }),
      });
      if (!res.ok) throw new Error(`telegram sendMessage failed: ${res.status}`);
    },
  };
}
