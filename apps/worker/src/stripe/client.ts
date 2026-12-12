/**
 * Thin Stripe REST client (no SDK, so the Worker bundle stays small).
 * Uses: GET /v1/balance and GET /v1/payment_intents/:id?expand[]=latest_charge.balance_transaction.
 */
export interface StripeBalance {
  availableCents: number;
  pendingCents: number;
}

export interface CheckoutLine {
  name: string;
  unitAmountCents: number;
  quantity: number;
  sku: string;
}

export interface CheckoutSessionInput {
  orderId: string;
  lines: CheckoutLine[];
  successUrl: string;
  cancelUrl: string;
  allowedCountries: string[];
  customerEmail?: string;
  /** Unix seconds; Stripe allows 30 minutes to 24 hours from creation. */
  expiresAt: number;
  /** Ask for marketing consent and get a recovery link if the session expires unpaid. */
  recovery?: boolean;
}

export interface StripeApi {
  balance(currency?: string): Promise<StripeBalance>;
  createCheckoutSession?(input: CheckoutSessionInput): Promise<{ id: string; url: string }>;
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

  /**
   * Hosted Checkout in payment mode. Prices come from our database (price_data), never
   * from the browser. The order id is the idempotency key, so a retried request cannot
   * create a second session.
   */
  async createCheckoutSession(input: CheckoutSessionInput): Promise<{ id: string; url: string }> {
    const p = new URLSearchParams();
    p.set("mode", "payment");
    p.set("success_url", input.successUrl);
    p.set("cancel_url", input.cancelUrl);
    p.set("client_reference_id", input.orderId);
    p.set("metadata[order_id]", input.orderId);
    p.set("payment_intent_data[metadata][order_id]", input.orderId);
    p.set("expires_at", String(input.expiresAt));
    p.set("phone_number_collection[enabled]", "true");
    if (input.customerEmail) p.set("customer_email", input.customerEmail);
    if (input.recovery) {
      // Cart recovery emails are promotional: Stripe collects the opt-in, and no promotion codes
      // are offered on the recovered session (a discount would bypass the margin lock).
      p.set("consent_collection[promotions]", "auto");
      p.set("after_expiration[recovery][enabled]", "true");
      p.set("after_expiration[recovery][allow_promotion_codes]", "false");
    }
    input.allowedCountries.forEach((c, i) => p.set(`shipping_address_collection[allowed_countries][${i}]`, c));
    input.lines.forEach((l, i) => {
      p.set(`line_items[${i}][quantity]`, String(l.quantity));
      p.set(`line_items[${i}][price_data][currency]`, "usd");
      p.set(`line_items[${i}][price_data][unit_amount]`, String(l.unitAmountCents));
      p.set(`line_items[${i}][price_data][product_data][name]`, l.name);
      p.set(`line_items[${i}][price_data][product_data][metadata][sku]`, l.sku);
    });
    const res = await this.f("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.secretKey}`,
        "content-type": "application/x-www-form-urlencoded",
        "idempotency-key": `checkout-${input.orderId}`,
      },
      body: p.toString(),
    });
    if (!res.ok) throw new Error(`Stripe checkout session failed: HTTP ${res.status}`);
    const s = (await res.json()) as { id: string; url: string };
    return { id: s.id, url: s.url };
  }

  /** Issues a refund. The idempotency key comes from guard(), so a retry never refunds twice. */
  async refund(paymentIntentId: string, amountCents: number, idempotencyKey: string): Promise<string> {
    const p = new URLSearchParams({ payment_intent: paymentIntentId, amount: String(amountCents) });
    const res = await this.f("https://api.stripe.com/v1/refunds", {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.secretKey}`,
        "content-type": "application/x-www-form-urlencoded",
        "idempotency-key": idempotencyKey,
      },
      body: p.toString(),
    });
    if (!res.ok) throw new Error(`Stripe refund failed: HTTP ${res.status}`);
    return ((await res.json()) as { id: string }).id;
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
