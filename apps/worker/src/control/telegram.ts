import { decideApproval, type Db } from "@ds/core";
import { safeEqual } from "../http/signature.js";
import { applyApproval, type ApplyDeps } from "./apply.js";
import { runCommand } from "./commands.js";

/** The Telegram Bot API calls the control plane uses. */
export interface TelegramApi {
  sendMessage(text: string, buttons?: { text: string; data: string }[][]): Promise<number>;
  answerCallback(callbackId: string, text: string): Promise<void>;
  editMessage(messageId: number, text: string): Promise<void>;
}

export function telegramApi(botToken: string, chatId: string, f: typeof fetch = fetch): TelegramApi {
  const call = async (method: string, body: Record<string, unknown>) => {
    const res = await f(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`telegram ${method} failed: HTTP ${res.status}`);
    return (await res.json()) as { result?: { message_id?: number } };
  };
  return {
    async sendMessage(text, buttons) {
      const r = await call("sendMessage", {
        chat_id: chatId,
        text: text.slice(0, 4000),
        ...(buttons ? { reply_markup: { inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) } } : {}),
      });
      return r.result?.message_id ?? 0;
    },
    async answerCallback(id, text) {
      await call("answerCallbackQuery", { callback_query_id: id, text: text.slice(0, 190) });
    },
    async editMessage(messageId, text) {
      await call("editMessageText", { chat_id: chatId, message_id: messageId, text: text.slice(0, 4000) });
    },
  };
}

/** Sends each new pending approval to Jake with Approve and Reject buttons. */
export async function sendPendingApprovals(db: Db, tg: TelegramApi): Promise<number> {
  const { rows } = await db.query<{ id: string; action: string; reason: string; amount_cents: string | null; expires_at: Date }>(
    `select id, action::text, reason, amount_cents, expires_at from approvals
      where status = 'pending' and telegram_message_id is null and expires_at > now() order by requested_at limit 10`,
  );
  for (const a of rows) {
    const amount = a.amount_cents === null ? "" : `\nAmount: $${(Number(a.amount_cents) / 100).toFixed(2)}`;
    const text = `APPROVAL NEEDED (${a.action})\n${a.reason}${amount}\nExpires ${a.expires_at.toISOString().slice(0, 16).replace("T", " ")} UTC; no answer means no.`;
    const msgId = await tg.sendMessage(text, [[{ text: "Approve", data: `ap:${a.id}:y` }, { text: "Reject", data: `ap:${a.id}:n` }]]);
    await db.query("update approvals set telegram_message_id = $2 where id = $1", [a.id, String(msgId)]);
  }
  return rows.length;
}

export interface TelegramConfig {
  chatId: string;
  webhookSecret: string;
}

/**
 * Handles one Telegram update. Only button presses and commands from Jake's own chat count;
 * anything else is ignored. The webhook secret header is checked by the caller.
 */
export async function handleTelegramUpdate(db: Db, update: any, cfg: TelegramConfig, tg: TelegramApi, deps: ApplyDeps = {}): Promise<string> {
  const cb = update?.callback_query;
  if (cb) {
    const chat = String(cb.message?.chat?.id ?? "");
    if (chat !== cfg.chatId) return "ignored: wrong chat";
    const m = /^ap:([0-9a-f-]{36}):([yn])$/.exec(String(cb.data ?? ""));
    if (!m) {
      await tg.answerCallback(cb.id, "Unknown button");
      return "ignored: bad data";
    }
    const [, id, yn] = m as unknown as [string, string, "y" | "n"];
    const who = `telegram:${cb.from?.id ?? "?"}`;
    const ok = await decideApproval(db, id, yn === "y", who);
    let outcome = ok ? (yn === "y" ? "Approved" : "Rejected") : "This request already expired or was decided";
    if (ok && yn === "y") outcome += `: ${await applyApproval(db, id, deps)}`;
    await tg.answerCallback(cb.id, outcome);
    if (cb.message?.message_id) await tg.editMessage(cb.message.message_id, `${cb.message.text ?? ""}\n\n${outcome}`);
    return outcome;
  }
  const msg = update?.message;
  if (msg && String(msg.chat?.id) === cfg.chatId && typeof msg.text === "string") {
    const who = `telegram:${msg.from?.id ?? "?"}`;
    const reply = await runCommand(db, msg.text, who, deps.notifier);
    if (reply === null) return "ignored: not a command";
    await tg.sendMessage(reply);
    // A new approval (e.g. /onboard_cj) goes out now rather than on the next 5-minute run.
    await sendPendingApprovals(db, tg);
    return reply;
  }
  return "ignored";
}

export function telegramSecretOk(header: string | null, secret: string): boolean {
  return Boolean(secret) && header !== null && safeEqual(header, secret);
}
