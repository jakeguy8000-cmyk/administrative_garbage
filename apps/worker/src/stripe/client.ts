/**
 * Thin Stripe REST client (no SDK, so the Worker bundle stays small).
 * Uses: GET /v1/balance and GET /v1/payment_intents/:id?expand[]=latest_charge.balance_transaction.
 */
export interface StripeBalance {
  availableCents: number;
  pendingCents: number;
}

export interface StripeApi {
  balance(currency?: string): Promise<StripeBalance>;
  /** The actual processing fee Stripe charged for a payment, from its balance transaction. */
  paymentFeeCents(paymentIntentId: string): Promise<number | null>;
}

export class StripeClient implements StripeApi {
  constructor(
    private readonly secretKey: string,
    private readonly f: typeof fetch = fetch,
  ) {}

  private async get(path: string): Promise<any> {
    const res = await this.f(`https://api.stripe.com${path}`, {
      headers: { authorization: `Bearer ${this.secretKey}` },
    });
    if (!res.ok) throw new Error(`Stripe ${path.split("?")[0]} failed: HTTP ${res.status}`);
    return res.json();
  }

  async balance(currency = "usd"): Promise<StripeBalance> {
    const b = await this.get("/v1/balance");
    const sum = (list: any[]) =>
      (list ?? []).filter((x) => x.currency === currency).reduce((s, x) => s + Number(x.amount), 0);
    return { availableCents: sum(b.available), pendingCents: sum(b.pending) };
  }

  async paymentFeeCents(paymentIntentId: string): Promise<number | null> {
    const pi = await this.get(
      `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=latest_charge.balance_transaction`,
    );
    const bt = pi?.latest_charge?.balance_transaction;
    if (!bt || typeof bt !== "object") return null; // not settled into the balance yet
    return Number(bt.fee);
  }
}
