/**
 * CJdropshipping API 2.0 client (https://developers.cjdropshipping.com/en/api/api2/).
 * Verified against the docs (2026-12-12): base URL, CJ-Access-Token header,
 * authentication/getAccessToken + refreshAccessToken, product/query, logistic/freightCalculate,
 * 1 request per second. Field names marked VERIFY come from the docs' field lists but
 * were not seen in a live response yet: check them on the first real call.
 */

export const CJ_BASE_URL = "https://developers.cjdropshipping.com/api2.0/v1";

export interface CjTokens {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
}

/** Where tokens are cached between runs (Workers KV in production). Never the database. */
export interface TokenStore {
  get(): Promise<CjTokens | null>;
  put(tokens: CjTokens): Promise<void>;
}

export class MemoryTokenStore implements TokenStore {
  private tokens: CjTokens | null = null;
  async get() {
    return this.tokens;
  }
  async put(t: CjTokens) {
    this.tokens = t;
  }
}

export class CjApiError extends Error {
  constructor(
    readonly code: number | null,
    message: string,
    readonly requestId?: string,
  ) {
    super(`CJ API error ${code ?? "?"}: ${message}${requestId ? ` (request ${requestId})` : ""}`);
  }
}

export interface CjVariant {
  vid: string;
  sku: string | null;
  costCents: number;
  /** Stock at the supplier's warehouse country. null = CJ did not report it. */
  stock: number | null;
}

export interface CjProduct {
  pid: string;
  name: string;
  variants: CjVariant[];
}

export interface FreightQuote {
  method: string;
  priceCents: number;
  daysMin: number;
  daysMax: number;
}

export interface CjOrderInput {
  /** Our order id. CJ treats it as the order number, which makes retries safe. */
  orderNumber: string;
  shipping: {
    countryCode: string;
    country: string;
    province: string;
    city: string;
    address: string;
    address2?: string;
    zip?: string;
    name: string;
    phone?: string;
    email?: string;
  };
  logisticName: string;
  fromCountryCode: string;
  products: { vid: string; quantity: number }[];
}

export interface CjOrderResult {
  cjOrderId: string;
  productAmountCents: number;
  postageAmountCents: number;
  orderAmountCents: number;
  orderStatus: string;
}

export interface SupplierApi {
  getProduct(pid: string, warehouseCountry: string): Promise<CjProduct>;
  freightQuote(vid: string, fromCountry: string, toCountry: string): Promise<FreightQuote[]>;
  createOrder?(input: CjOrderInput): Promise<CjOrderResult>;
}

interface Envelope<T> {
  code: number;
  result?: boolean;
  message?: string;
  data: T;
  requestId?: string;
}

// VERIFY: CJ's token-expired / invalid codes. Any of these triggers one re-authentication.
const AUTH_ERROR_CODES = new Set([1600001, 1600002, 1600003]);

/** Dollars (number or string) to integer cents, rounded UP: costs are never understated. */
export function costToCents(v: unknown): number {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim());
  if (!Number.isFinite(n) || n < 0) throw new CjApiError(null, `unparseable price: ${String(v)}`);
  return Math.ceil(Math.round(n * 100_000) / 1_000);
}

/** "7-12" -> [7, 12]; "12" -> [12, 12]. */
export function parseAging(v: unknown): [number, number] | null {
  const m = String(v ?? "").match(/(\d+)\s*(?:-|~|to)?\s*(\d+)?/);
  if (!m) return null;
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  return [Math.min(a, b), Math.max(a, b)];
}

export interface CjClientOptions {
  apiKey: string;
  tokens: TokenStore;
  fetch?: typeof fetch;
  baseUrl?: string;
  /** CJ allows 1 request per second. */
  minIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class CjClient implements SupplierApi {
  private readonly f: typeof fetch;
  private readonly base: string;
  private readonly interval: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private last = Number.NEGATIVE_INFINITY;

  constructor(private readonly o: CjClientOptions) {
    this.f = o.fetch ?? fetch;
    this.base = o.baseUrl ?? CJ_BASE_URL;
    this.interval = o.minIntervalMs ?? 1100;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = o.now ?? Date.now;
  }

  private async throttle() {
    const wait = this.last + this.interval - this.now();
    if (wait > 0) await this.sleep(wait);
    this.last = this.now();
  }

  private async raw<T>(method: "GET" | "POST", path: string, opts: { query?: Record<string, string>; body?: unknown; token?: string }): Promise<Envelope<T>> {
    await this.throttle();
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (opts.token) headers["CJ-Access-Token"] = opts.token;
    const res = await this.f(url.toString(), {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    if (res.status === 401) return { code: 1600001, message: "HTTP 401", data: null as T };
    if (!res.ok) throw new CjApiError(null, `HTTP ${res.status}`);
    return (await res.json()) as Envelope<T>;
  }

  private async authenticate(forceNew: boolean): Promise<string> {
    const cached = await this.o.tokens.get();
    const nowIso = new Date(this.now()).toISOString();
    if (cached && !forceNew && cached.accessTokenExpiresAt > nowIso) return cached.accessToken;

    let env: Envelope<Record<string, string> | null>;
    if (cached && cached.refreshTokenExpiresAt > nowIso) {
      env = await this.raw("POST", "/authentication/refreshAccessToken", { body: { refreshToken: cached.refreshToken } });
      if (env.code !== 200 || !env.data) env = await this.getNewToken();
    } else {
      env = await this.getNewToken();
    }
    if (env.code !== 200 || !env.data) throw new CjApiError(env.code, env.message ?? "authentication failed", env.requestId);
    // VERIFY field names against a live response.
    const d = env.data;
    const tokens: CjTokens = {
      accessToken: String(d.accessToken),
      accessTokenExpiresAt: new Date(String(d.accessTokenExpiryDate)).toISOString(),
      refreshToken: String(d.refreshToken),
      refreshTokenExpiresAt: new Date(String(d.refreshTokenExpiryDate)).toISOString(),
    };
    await this.o.tokens.put(tokens);
    return tokens.accessToken;
  }

  private getNewToken() {
    return this.raw<Record<string, string> | null>("POST", "/authentication/getAccessToken", { body: { apiKey: this.o.apiKey } });
  }

  private async call<T>(method: "GET" | "POST", path: string, opts: { query?: Record<string, string>; body?: unknown } = {}): Promise<T> {
    let token = await this.authenticate(false);
    let env = await this.raw<T>(method, path, { ...opts, token });
    if (AUTH_ERROR_CODES.has(env.code)) {
      token = await this.authenticate(true);
      env = await this.raw<T>(method, path, { ...opts, token });
    }
    if (env.code !== 200) throw new CjApiError(env.code, env.message ?? "request failed", env.requestId);
    return env.data;
  }

  async getProduct(pid: string, warehouseCountry: string): Promise<CjProduct> {
    const d = await this.call<any>("GET", "/product/query", { query: { pid } });
    if (!d || !Array.isArray(d.variants)) throw new CjApiError(null, `product ${pid} has no variants in the response`);
    return {
      pid: String(d.pid ?? pid),
      name: String(d.productNameEn ?? ""),
      variants: d.variants.map((v: any): CjVariant => {
        // VERIFY: variants[].inventories[] with countryCode and totalInventory.
        const inv = Array.isArray(v.inventories)
          ? v.inventories.find((i: any) => String(i.countryCode).toUpperCase() === warehouseCountry.toUpperCase())
          : undefined;
        return {
          vid: String(v.vid),
          sku: v.variantSku ? String(v.variantSku) : null,
          costCents: costToCents(v.variantSellPrice),
          stock: inv && Number.isFinite(Number(inv.totalInventory)) ? Number(inv.totalInventory) : null,
        };
      }),
    };
  }

  /**
   * shopping/order/createOrderV2 with payType 2 (pay from the CJ balance at creation).
   * VERIFY: the docs list a `platformToken` header; it is left out here because we are
   * not a marketplace platform. Check on the first sandbox order (isSandbox is available).
   */
  async createOrder(input: CjOrderInput): Promise<CjOrderResult> {
    const s = input.shipping;
    const d = await this.call<any>("POST", "/shopping/order/createOrderV2", {
      body: {
        orderNumber: input.orderNumber,
        shippingCountryCode: s.countryCode,
        shippingCountry: s.country,
        shippingProvince: s.province,
        shippingCity: s.city,
        shippingAddress: s.address,
        shippingAddress2: s.address2 ?? "",
        shippingZip: s.zip ?? "",
        shippingCustomerName: s.name,
        shippingPhone: s.phone ?? "",
        email: s.email ?? "",
        logisticName: input.logisticName,
        fromCountryCode: input.fromCountryCode,
        payType: 2,
        products: input.products,
      },
    });
    if (!d?.orderId) throw new CjApiError(null, "createOrder returned no orderId");
    return {
      cjOrderId: String(d.orderId),
      productAmountCents: costToCents(d.productAmount ?? 0),
      postageAmountCents: costToCents(d.postageAmount ?? 0),
      orderAmountCents: costToCents(d.orderAmount ?? 0),
      orderStatus: String(d.orderStatus ?? ""),
    };
  }

  async freightQuote(vid: string, fromCountry: string, toCountry: string): Promise<FreightQuote[]> {
    const d = await this.call<any[]>("POST", "/logistic/freightCalculate", {
      body: { startCountryCode: fromCountry, endCountryCode: toCountry, products: [{ quantity: 1, vid }] },
    });
    const out: FreightQuote[] = [];
    for (const q of d ?? []) {
      const days = parseAging(q.logisticAging);
      if (!days) continue;
      // Take the higher of the listed price and the total postage (which can include taxes).
      const price = Math.max(costToCents(q.logisticPrice ?? 0), costToCents(q.totalPostageFee ?? 0));
      out.push({ method: String(q.logisticName), priceCents: price, daysMin: days[0], daysMax: days[1] });
    }
    return out;
  }
}
