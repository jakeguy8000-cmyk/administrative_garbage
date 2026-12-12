/** Web Crypto helpers (available in Cloudflare Workers and Node 22). */
const enc = new TextEncoder();

async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

function base64(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

/** Constant-time comparison of two strings. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Verifies a Stripe-Signature header per docs.stripe.com/webhooks (manual verification):
 * HMAC-SHA256 of "<t>.<raw body>" with the endpoint secret, compared to every v1 entry,
 * and a timestamp within `toleranceSec` (Stripe's libraries default to 300).
 */
export async function verifyStripeSignature(
  rawBody: string,
  header: string | null,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
  toleranceSec = 300,
): Promise<boolean> {
  if (!header) return false;
  let t: string | null = null;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t") t = v;
    else if (k === "v1") v1.push(v);
  }
  if (!t || !/^\d+$/.test(t) || v1.length === 0) return false;
  const expected = hex(await hmacSha256(secret, `${t}.${rawBody}`));
  if (!v1.some((s) => safeEqual(s, expected))) return false;
  return Math.abs(nowSec - Number(t)) <= toleranceSec;
}

/** Builds a valid header (tests and local tooling only). */
export async function signStripePayload(rawBody: string, secret: string, t: number): Promise<string> {
  return `t=${t},v1=${hex(await hmacSha256(secret, `${t}.${rawBody}`))}`;
}

/** CJ webhooks: header `sign` = Base64(HmacSHA256(key = openId, message = raw body)). */
export async function verifyCjSignature(rawBody: string, header: string | null, openId: string): Promise<boolean> {
  if (!header) return false;
  return safeEqual(header.trim(), base64(await hmacSha256(openId, rawBody)));
}

export async function signCjPayload(rawBody: string, openId: string): Promise<string> {
  return base64(await hmacSha256(openId, rawBody));
}

/** Unsubscribe-link token: HMAC of the lowercased address, base64url. */
export async function emailToken(email: string, secret: string): Promise<string> {
  return base64(await hmacSha256(secret, `unsub:${email.trim().toLowerCase()}`)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
