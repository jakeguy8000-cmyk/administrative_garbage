import { describe, expect, it } from "vitest";
import { CjApiError, CjClient, MemoryTokenStore, costToCents, parseAging } from "../src/cj/client.js";

function fakeFetch(handlers: Record<string, (body: any, headers: Record<string, string>) => any>) {
  const calls: { path: string; headers: Record<string, string>; body: any }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace("/api2.0/v1", "");
    const headers = init.headers as Record<string, string>;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, headers, body });
    const h = handlers[path];
    if (!h) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify(h(body, headers)), { status: 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

const token = (n: number) => ({
  code: 200,
  result: true,
  data: {
    accessToken: `tok-${n}`,
    accessTokenExpiryDate: "2099-01-01T00:00:00+08:00",
    refreshToken: `ref-${n}`,
    refreshTokenExpiryDate: "2099-01-01T00:00:00+08:00",
  },
});

const product = {
  code: 200,
  data: {
    pid: "P1",
    productNameEn: "Lamp",
    variants: [
      { vid: "V1", variantSku: "S1", variantSellPrice: 3.661, inventories: [{ countryCode: "CN", totalInventory: 500 }, { countryCode: "US", totalInventory: 3 }] },
      { vid: "V2", variantSku: "S2", variantSellPrice: "4.10" },
    ],
  },
};

describe("CJ client", () => {
  it("authenticates once, caches the token, and sends it in CJ-Access-Token", async () => {
    let n = 0;
    const { f, calls } = fakeFetch({
      "/authentication/getAccessToken": () => token(++n),
      "/product/query": () => product,
    });
    const cj = new CjClient({ apiKey: "key", tokens: new MemoryTokenStore(), fetch: f, minIntervalMs: 0 });
    await cj.getProduct("P1", "CN");
    await cj.getProduct("P1", "CN");
    expect(calls.filter((c) => c.path === "/authentication/getAccessToken")).toHaveLength(1);
    expect(calls.at(-1)!.headers["CJ-Access-Token"]).toBe("tok-1");
  });

  it("parses variants: cost rounded up to the cent, stock from the warehouse country only", async () => {
    const { f } = fakeFetch({ "/authentication/getAccessToken": () => token(1), "/product/query": () => product });
    const cj = new CjClient({ apiKey: "key", tokens: new MemoryTokenStore(), fetch: f, minIntervalMs: 0 });
    const p = await cj.getProduct("P1", "CN");
    expect(p.variants).toEqual([
      { vid: "V1", sku: "S1", costCents: 367, stock: 500 },
      { vid: "V2", sku: "S2", costCents: 410, stock: null },
    ]);
  });

  it("re-authenticates once when the token is rejected", async () => {
    let n = 0;
    let first = true;
    const { f, calls } = fakeFetch({
      "/authentication/getAccessToken": () => token(++n),
      "/authentication/refreshAccessToken": () => token(++n),
      "/product/query": () => {
        if (first) {
          first = false;
          return { code: 1600001, message: "token invalid", data: null };
        }
        return product;
      },
    });
    const cj = new CjClient({ apiKey: "key", tokens: new MemoryTokenStore(), fetch: f, minIntervalMs: 0 });
    await cj.getProduct("P1", "CN");
    expect(calls.map((c) => c.path)).toEqual([
      "/authentication/getAccessToken",
      "/product/query",
      "/authentication/refreshAccessToken",
      "/product/query",
    ]);
  });

  it("throws CjApiError on a business error", async () => {
    const { f } = fakeFetch({
      "/authentication/getAccessToken": () => token(1),
      "/product/query": () => ({ code: 1600100, message: "param error", data: null, requestId: "r1" }),
    });
    const cj = new CjClient({ apiKey: "key", tokens: new MemoryTokenStore(), fetch: f, minIntervalMs: 0 });
    await expect(cj.getProduct("P1", "CN")).rejects.toBeInstanceOf(CjApiError);
  });

  it("waits so calls stay at one per second", async () => {
    let clock = 0;
    const waits: number[] = [];
    const { f } = fakeFetch({ "/authentication/getAccessToken": () => token(1), "/product/query": () => product });
    const cj = new CjClient({
      apiKey: "key",
      tokens: new MemoryTokenStore(),
      fetch: f,
      now: () => clock,
      sleep: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
    });
    await cj.getProduct("P1", "CN");
    await cj.getProduct("P1", "CN");
    expect(waits).toEqual([1100, 1100]);
  });

  it("parses freight quotes and keeps the higher of price and total postage", async () => {
    const { f, calls } = fakeFetch({
      "/authentication/getAccessToken": () => token(1),
      "/logistic/freightCalculate": () => ({
        code: 200,
        data: [
          { logisticName: "CJPacket", logisticAging: "7-12", logisticPrice: 4.2, totalPostageFee: 4.5 },
          { logisticName: "Slow", logisticAging: "20", logisticPrice: 1.1 },
        ],
      }),
    });
    const cj = new CjClient({ apiKey: "key", tokens: new MemoryTokenStore(), fetch: f, minIntervalMs: 0 });
    const q = await cj.freightQuote("V1", "CN", "US");
    expect(q).toEqual([
      { method: "CJPacket", priceCents: 450, daysMin: 7, daysMax: 12 },
      { method: "Slow", priceCents: 110, daysMin: 20, daysMax: 20 },
    ]);
    expect(calls.at(-1)!.body).toEqual({ startCountryCode: "CN", endCountryCode: "US", products: [{ quantity: 1, vid: "V1" }] });
  });

  it("helpers", () => {
    expect(costToCents("3.66")).toBe(366);
    expect(costToCents(0.1 + 0.2)).toBe(30);
    expect(() => costToCents("abc")).toThrow();
    expect(parseAging("5~9")).toEqual([5, 9]);
    expect(parseAging("")).toBeNull();
  });
});
