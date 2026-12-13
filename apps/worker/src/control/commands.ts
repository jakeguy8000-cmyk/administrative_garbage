import { int, raiseAlert, requestApproval, resetSwitches, silentNotifier, tripBreaker, type Db, type Notifier, type Switch } from "@ds/core";
import { dashboardSummary } from "./dashboard.js";

/**
 * Jake's Telegram commands. The caller has already checked the webhook secret and that the
 * message came from Jake's own chat; nothing here moves money.
 */

/** Typo guard: a wallet balance above this is almost certainly a mistyped number. */
const MAX_WALLET_ENTRY_CENTS = 1_000_000;

const usd = (c: number) => `$${(c / 100).toFixed(2)}`;

export const HELP = [
  "Commands:",
  "/status - profit, cash, queue and alerts",
  "/wallet - show the CJ balance the cash gate can use",
  "/wallet 75.00 - record the balance CJ shows you right now",
  "/onboard_cj - add CJdropshipping as a supplier (asks for your approval)",
  "/enable trading|fulfillment|repricing|ads - switch on",
  "/disable trading|fulfillment|repricing|ads - switch off",
  "/disable all - stop trading, fulfillment and ads at once",
].join("\n");

/** Dollars as Jake types them ("75", "75.5", "$75.00") to integer cents, or null. */
export function parseDollars(s: string): number | null {
  const m = /^\$?(\d{1,7})(?:\.(\d{1,2}))?$/.exec(s.trim().replace(/,/g, ""));
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? "0").padEnd(2, "0"));
}

/** What the cash gate can spend now: the latest wallet snapshot less supplier payments since. */
export async function usableWallet(db: Db): Promise<{ cents: number; takenAt: Date | null }> {
  const r = (await db.query<{ w: string; spent: string; taken_at: Date }>(
    `select c.supplier_wallet_cents w, c.taken_at,
            (select coalesce(sum(amount_cents), 0) from spend_ledger
              where kind = 'supplier_payment' and created_at > c.taken_at) spent
       from cash_snapshots c order by c.taken_at desc, c.id desc limit 1`,
  )).rows[0];
  return r ? { cents: Math.max(0, int(r.w) - int(r.spent)), takenAt: r.taken_at } : { cents: 0, takenAt: null };
}

/**
 * Records the CJ balance Jake reads off CJ's dashboard. Stripe figures are carried from the last
 * snapshot; the 15-minute job refreshes them and carries this wallet value forward. Payments made
 * after this moment are subtracted by the cash gate, so entering a balance can never double-spend.
 */
async function setWallet(db: Db, cents: number, by: string, notifier: Notifier): Promise<string> {
  const before = await usableWallet(db);
  await db.query(
    `insert into cash_snapshots (stripe_available_cents, stripe_pending_cents, supplier_wallet_cents, committed_unplaced_cents)
     select coalesce(l.stripe_available_cents, 0), coalesce(l.stripe_pending_cents, 0), $1, coalesce(l.committed_unplaced_cents, 0)
       from (select 1) one
       left join lateral (select * from cash_snapshots order by taken_at desc, id desc limit 1) l on true`,
    [cents],
  );
  await raiseAlert(db, { severity: "info", kind: "wallet_entered", message: `CJ wallet set to ${usd(cents)} by ${by} (was ${usd(before.cents)} usable)` }, notifier);
  return `CJ wallet recorded: ${usd(cents)} (was ${usd(before.cents)} usable). Orders waiting for funds are retried within 5 minutes.`;
}

/** Adds CJ as a supplier waiting for approval (CLAUDE.md section 11) and queues the approval. */
async function onboardCj(db: Db): Promise<string> {
  const existing = (await db.query<{ id: string; status: string }>(
    "select id, status from suppliers where platform = 'cjdropshipping' order by created_at limit 1",
  )).rows[0];
  if (existing?.status === "active") return `CJ is already an active supplier.\nSupplier id: ${existing.id}`;
  if (existing?.status === "suspended") return `CJ is suspended (supplier id ${existing.id}). Reactivating it is done by hand.`;

  const id = existing?.id ?? (await db.query<{ id: string }>(
    "insert into suppliers (name, platform, credentials_ref) values ('CJdropshipping', 'cjdropshipping', 'CJ_API_KEY') returning id",
  )).rows[0]!.id;
  const open = (await db.query(
    "select 1 from approvals where action = 'onboard_supplier' and status = 'pending' and expires_at > now() and payload->>'supplierId' = $1",
    [id],
  )).rowCount;
  if (!open) {
    await requestApproval(db, "onboard_supplier", { supplierId: id }, "Add CJdropshipping as an active supplier. Its products can then be scored and published.");
  }
  return `CJ added as a supplier waiting for your approval (id ${id}). Press Approve on the next message.`;
}

const SWITCHES: Switch[] = ["trading", "fulfillment", "repricing", "ads"];

async function enable(db: Db, sw: string, by: string): Promise<string> {
  if (!SWITCHES.includes(sw as Switch)) return `Usage: /enable trading|fulfillment|repricing|ads`;
  const s = (await db.query<{ tripped_reason: string | null; ads_unlocked_at: Date | null; fulfillment_enabled: boolean }>(
    "select tripped_reason, ads_unlocked_at, fulfillment_enabled from system_state",
  )).rows[0]!;
  // Ads unlock only through the profit gate and its approval (CLAUDE.md section 10).
  if (sw === "ads" && !s.ads_unlocked_at) return "Ads are still locked: they unlock only after $300 of 30-day profit and your approval.";
  await resetSwitches(db, [sw as Switch], by);
  const notes: string[] = [];
  if (s.tripped_reason) notes.push(`It had been switched off because: ${s.tripped_reason}. If that is still true, it will switch off again.`);
  if (sw === "fulfillment" && (await usableWallet(db)).cents === 0) notes.push("The CJ wallet shows $0 usable: orders will wait until you send /wallet <amount>.");
  if (sw === "trading" && !s.fulfillment_enabled) notes.push("Fulfillment is still off: paid orders will wait until you /enable fulfillment.");
  return [`${sw} is on.`, ...notes].join("\n");
}

async function disable(db: Db, sw: string, by: string, notifier: Notifier): Promise<string> {
  // "all" stops everything that spends or takes money. Repricing stays on so prices keep up with
  // supplier costs (it only ever raises them); turn it off by name if needed.
  const list: Switch[] | null = sw === "all" ? ["trading", "fulfillment", "ads"] : SWITCHES.includes(sw as Switch) ? [sw as Switch] : null;
  if (!list) return "Usage: /disable trading|fulfillment|repricing|ads|all";
  const changed = await tripBreaker(db, list, `switched off by ${by}`, notifier);
  return changed ? `${list.join(", ")} off.` : `${list.join(", ")} already off.`;
}

/** Runs one command from Jake's chat and returns the reply text, or null when it is not a command. */
export async function runCommand(db: Db, text: string, by: string, notifier: Notifier = silentNotifier): Promise<string | null> {
  const [rawCmd, ...args] = text.trim().split(/\s+/);
  if (!rawCmd?.startsWith("/")) return null;
  const cmd = rawCmd.replace(/@\w+$/, "").toLowerCase(); // "/wallet@MyBot" in group chats
  const arg = (args[0] ?? "").toLowerCase();

  switch (cmd) {
    case "/status":
      return dashboardSummary(db);
    case "/start":
    case "/help":
      return HELP;
    case "/wallet": {
      if (!args.length) {
        const w = await usableWallet(db);
        return `CJ wallet usable now: ${usd(w.cents)}${w.takenAt ? ` (entered ${w.takenAt.toISOString().slice(0, 16).replace("T", " ")} UTC, less payments since)` : " (never entered)"}`;
      }
      const cents = parseDollars(args.join(""));
      if (cents === null) return "Usage: /wallet 75.00 (the balance CJ shows you, in dollars)";
      if (cents > MAX_WALLET_ENTRY_CENTS) return `${usd(cents)} looks like a typo, so nothing was recorded. Send the balance in dollars, e.g. /wallet 75.00`;
      return setWallet(db, cents, by, notifier);
    }
    case "/onboard_cj":
      return onboardCj(db);
    case "/enable":
      return enable(db, arg, by);
    case "/disable":
      return disable(db, arg, by, notifier);
    default:
      return `Unknown command.\n${HELP}`;
  }
}
