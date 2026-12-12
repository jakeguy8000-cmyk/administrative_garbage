import { silentNotifier, type Db, type Notifier } from "@ds/core";
import type { SupplierApi } from "../cj/client.js";
import type { Mailer } from "../mail.js";
import type { StripeApi } from "../stripe/client.js";
import { startCheckout, joinWaitlist, type CheckoutRequest } from "../shop/checkout.js";
import { receiveCjEvent } from "../shop/cjEvents.js";
import { processInbox } from "../shop/inbox.js";
import { receiveStripeEvent } from "../shop/stripeEvents.js";
import { handleSupportMessage, lookupOrder } from "../shop/support.js";
import type { ApplyDeps } from "../control/apply.js";
import { dashboardHtml, loadDashboard } from "../control/dashboard.js";
import { handleTelegramUpdate, telegramSecretOk, type TelegramApi, type TelegramConfig } from "../control/telegram.js";
import { unsubscribe } from "../jobs/recovery.js";
import { safeEqual } from "./signature.js";

export interface RouterDeps {
  db: Db;
  stripe: Required<Pick<StripeApi, "createCheckoutSession">>;
  cj: Required<Pick<SupplierApi, "createOrder">>;
  mailer: Mailer;
  notifier?: Notifier;
  storeOrigin: string;
  storeUrl: string;
  stripeWebhookSecret: string;
  cjOpenId: string;
  /** Runs work after the response is sent (ctx.waitUntil in the Worker). */
  waitUntil: (p: Promise<unknown>) => void;
  /** Phase 4 */
  telegram?: { api: TelegramApi; cfg: TelegramConfig } | null;
  adminPassword?: string;
  unsubscribeSecret?: string;
  applyDeps?: ApplyDeps;
}

/** HTTP Basic auth for /admin. With no password configured the page is off. */
function adminOk(req: Request, password: string | undefined): boolean {
  if (!password || password.length < 16) return false;
  const h = req.headers.get("authorization") ?? "";
  if (!h.startsWith("Basic ")) return false;
  let decoded = "";
  try {
    decoded = atob(h.slice(6));
  } catch {
    return false;
  }
  const pass = decoded.slice(decoded.indexOf(":") + 1);
  return safeEqual(pass, password);
}

const html = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY" } });

const API_BODY_LIMIT = 16 * 1024;
const WEBHOOK_BODY_LIMIT = 512 * 1024;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function cors(origin: string): Record<string, string> {
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, GET, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

/** Reads the body as text, refusing anything over the limit (checked on the bytes, not the header). */
async function readBody(req: Request, limit: number): Promise<string | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > limit) return null;
  const buf = await req.arrayBuffer();
  if (buf.byteLength > limit) return null;
  return new TextDecoder().decode(buf);
}

async function readJson(req: Request): Promise<any | undefined> {
  const text = await readBody(req, API_BODY_LIMIT);
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.length > 0 && v.length <= max ? v.trim() : undefined);

/**
 * The Worker's HTTP surface. The storefront is static and calls only the /api routes;
 * Stripe and CJ call the /webhooks routes. Webhooks are verified and stored before we
 * answer 200, and processed after the response so CJ's 3-second deadline is always met.
 */
export async function handleRequest(req: Request, deps: RouterDeps): Promise<Response> {
  const url = new URL(req.url);
  const notifier = deps.notifier ?? silentNotifier;
  const isApi = url.pathname.startsWith("/api/");
  const origin = req.headers.get("origin");
  const allowed = origin === deps.storeOrigin;
  const h = isApi && allowed ? cors(deps.storeOrigin) : {};

  if (req.method === "OPTIONS" && isApi) return new Response(null, { status: allowed ? 204 : 403, headers: h });

  // Browsers send Origin on cross-site POSTs; refuse any other site calling our API.
  if (isApi && req.method === "POST" && origin !== null && !allowed) return json({ error: "forbidden" }, 403);

  const route = `${req.method} ${url.pathname}`;
  try {
    switch (route) {
      case "GET /api/health": {
        await deps.db.query("select 1");
        return json({ ok: true }, 200, h);
      }

      case "POST /api/checkout": {
        const body = await readJson(req);
        if (!body) return json({ error: "bad_request" }, 400, h);
        const request: CheckoutRequest = {
          items: Array.isArray(body.items) ? body.items.slice(0, 50) : [],
          email: str(body.email, 320),
          channel: str(body.channel, 40),
          utm: typeof body.utm === "object" && body.utm !== null ? pickUtm(body.utm) : undefined,
        };
        const result = await startCheckout(deps.db, deps.stripe, request, { storeUrl: deps.storeUrl });
        const status = result.status === "ok" ? 200 : result.status === "closed" ? 409 : 422;
        return json(result, status, h);
      }

      case "POST /api/waitlist": {
        const body = await readJson(req);
        const email = str(body?.email, 320);
        if (!email || !EMAIL.test(email)) return json({ error: "bad_email" }, 422, h);
        const productId = str(body?.productId, 36);
        const ok = await joinWaitlist(deps.db, email, productId && /^[0-9a-f-]{36}$/i.test(productId) ? productId : null);
        return json({ ok }, 200, h);
      }

      case "POST /api/order-status": {
        const body = await readJson(req);
        const code = str(body?.code, 20);
        const email = str(body?.email, 320);
        if (!code || !email) return json({ error: "bad_request" }, 400, h);
        const view = await lookupOrder(deps.db, code, email);
        // Same answer for "no such order" and "wrong email", so codes cannot be probed.
        return view ? json(view, 200, h) : json({ error: "not_found" }, 404, h);
      }

      case "POST /api/support": {
        const body = await readJson(req);
        const email = str(body?.email, 320);
        const text = str(body?.message, 4000);
        if (!email || !EMAIL.test(email) || !text) return json({ error: "bad_request" }, 400, h);
        const outcome = await handleSupportMessage(deps.db, deps.mailer, { email, orderCode: str(body?.code, 20), text }, notifier);
        return json({ ok: true, outcome }, 200, h);
      }

      case "POST /webhooks/stripe": {
        const raw = await readBody(req, WEBHOOK_BODY_LIMIT);
        if (raw === null) return json({ error: "too_large" }, 413);
        const stored = await receiveStripeEvent(deps.db, raw, req.headers.get("stripe-signature"), deps.stripeWebhookSecret);
        if (!stored) return json({ error: "bad_signature" }, 400);
        if (stored.isNew) deps.waitUntil(processInbox(deps.db, deps.cj, notifier));
        return json({ received: true });
      }

      case "POST /webhooks/cj": {
        const raw = await readBody(req, WEBHOOK_BODY_LIMIT);
        if (raw === null) return json({ error: "too_large" }, 413);
        const stored = await receiveCjEvent(deps.db, raw, req.headers.get("sign"), deps.cjOpenId);
        if (!stored) return json({ error: "bad_signature" }, 401);
        if (stored.isNew) deps.waitUntil(processInbox(deps.db, deps.cj, notifier));
        return json({ received: true });
      }

      case "POST /webhooks/telegram": {
        if (!deps.telegram || !telegramSecretOk(req.headers.get("x-telegram-bot-api-secret-token"), deps.telegram.cfg.webhookSecret)) {
          return json({ error: "forbidden" }, 403);
        }
        const raw = await readBody(req, API_BODY_LIMIT);
        let update: unknown = null;
        try {
          update = raw === null ? null : JSON.parse(raw);
        } catch {
          update = null;
        }
        if (update) await handleTelegramUpdate(deps.db, update, deps.telegram.cfg, deps.telegram.api, { notifier, ...deps.applyDeps });
        return json({ ok: true });
      }

      case "GET /admin": {
        if (!adminOk(req, deps.adminPassword)) {
          return new Response("Authentication required", { status: 401, headers: { "www-authenticate": 'Basic realm="store", charset="UTF-8"' } });
        }
        return html(dashboardHtml(await loadDashboard(deps.db)));
      }

      case "GET /unsubscribe":
      case "POST /unsubscribe": {
        // GET shows a confirm button (mail scanners prefetch links); POST is the one-click unsubscribe.
        const e = url.searchParams.get("e") ?? "";
        const tok = url.searchParams.get("t") ?? "";
        if (req.method === "GET") {
          const q = new URLSearchParams({ e, t: tok }).toString();
          return html(`<!doctype html><meta name="viewport" content="width=device-width"><title>Unsubscribe</title><body style="font:16px system-ui;padding:24px"><form method="post" action="/unsubscribe?${q.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"><p>Stop marketing emails to this address?</p><button type="submit">Unsubscribe</button></form><p style="color:#666">Order and shipping emails still arrive.</p></body>`);
        }
        const ok = await unsubscribe(deps.db, e, tok, deps.unsubscribeSecret ?? "");
        return html(ok ? "<!doctype html><title>Unsubscribed</title><p>You are unsubscribed. Order and shipping emails still arrive.</p>" : "<!doctype html><title>Link not valid</title><p>This link is not valid.</p>", ok ? 200 : 400);
      }

      default:
        return json({ error: "not_found" }, 404, h);
    }
  } catch (err) {
    console.error(route, err);
    return json({ error: "server_error" }, 500, h);
  }
}

function pickUtm(v: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]) {
    const s = str(v[k], 100);
    if (s) out[k] = s;
  }
  return out;
}
