import { offeredTiers, type BundleTier, type PricingRules } from "@ds/pricing";
import { CSS, JS } from "./assets.js";
import { esc, jsonScript, money, safeUrl, slugify } from "./html.js";

export interface StoreConfig {
  name: string;
  url: string;
  apiUrl: string;
  supportEmail: string;
  legalName: string;
  businessAddress: string;
  returnDays: number;
  currency: string;
}

export interface ProductContent {
  headline?: string;
  description?: string;
  bullets?: string[];
  images?: string[];
  faq?: { q: string; a: string }[];
  specs?: Record<string, string>;
}

export interface CatalogVariant {
  sku: string;
  options: Record<string, string>;
  priceCents: number;
  /** Shown struck through only when set; the rulebook requires it to be a real, sourced price. */
  compareAtCents: number | null;
  landedCents: number;
  available: boolean;
  shipDaysMin: number | null;
  shipDaysMax: number | null;
}

export interface CatalogProduct {
  id: string;
  slug: string | null;
  title: string;
  category: string | null;
  content: ProductContent;
  seo: { title?: string; description?: string };
  variants: CatalogVariant[];
}

export interface BuildInput {
  store: StoreConfig;
  products: CatalogProduct[];
  handlingDays: number;
  promiseShipDays: number;
  bundleTiers: BundleTier[];
  rules: PricingRules;
  builtAt: Date;
}

/** Path to file content. Paths end in index.html for pages so Pages serves clean URLs. */
export type Site = Map<string, string>;

const base = (u: string) => u.replace(/\/$/, "");
const productPath = (p: CatalogProduct) => `/p/${p.slug ?? slugify(p.title)}/`;

function layout(s: StoreConfig, page: { title: string; description?: string; path: string; body: string; head?: string; noindex?: boolean }): string {
  const canonical = base(s.url) + page.path;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(page.title)}</title>
${page.description ? `<meta name="description" content="${esc(page.description)}">` : ""}
<link rel="canonical" href="${esc(canonical)}">
${page.noindex ? '<meta name="robots" content="noindex">' : ""}
<meta property="og:title" content="${esc(page.title)}"><meta property="og:url" content="${esc(canonical)}"><meta property="og:site_name" content="${esc(s.name)}">
<link rel="stylesheet" href="/assets/site.css">
${page.head ?? ""}
<script>window.__STORE__=${jsonScript({ apiUrl: base(s.apiUrl), currency: s.currency })}</script>
</head><body>
<header class="site"><div class="wrap"><a class="brand" href="/">${esc(s.name)}</a>
<nav><a href="/track/">Track order</a><a href="/cart/">Cart <span data-cart-count></span></a></nav></div></header>
<main><div class="wrap">${page.body}</div></main>
<footer class="site"><div class="wrap">
<p><a href="/policies/shipping/">Shipping</a><a href="/policies/returns/">Returns and refunds</a><a href="/policies/privacy/">Privacy</a><a href="/policies/terms/">Terms</a><a href="/support/">Contact</a></p>
<p>${esc(s.legalName)} · ${esc(s.businessAddress)} · <a href="mailto:${esc(s.supportEmail)}">${esc(s.supportEmail)}</a></p>
</div></footer>
<script src="/assets/app.js" defer></script>
</body></html>
`;
}

interface Window {
  min: number;
  max: number;
}

function deliveryWindow(p: CatalogProduct, handling: number): Window | null {
  const vs = p.variants.filter((v) => v.available && v.shipDaysMin != null && v.shipDaysMax != null);
  if (!vs.length) return null;
  return { min: handling + Math.min(...vs.map((v) => v.shipDaysMin!)), max: handling + Math.max(...vs.map((v) => v.shipDaysMax!)) };
}

/** Tiers offered on every variant of a product, so the headline offer is true for any choice. */
function commonTiers(p: CatalogProduct, input: BuildInput): BundleTier[] {
  const per = p.variants.map((v) => new Set(offeredTiers(v.priceCents, v.landedCents, input.bundleTiers, input.rules).map((t) => t.qty)));
  return input.bundleTiers.filter((t) => per.length > 0 && per.every((s) => s.has(t.qty))).sort((a, b) => a.qty - b.qty);
}

const optionLabel = (v: CatalogVariant) => Object.values(v.options ?? {}).join(" / ") || v.sku;
const pct = (f: number) => `${Math.round(f * 100)}%`;
const lowestPrice = (p: CatalogProduct) => Math.min(...p.variants.map((v) => v.priceCents));
const isAvailable = (p: CatalogProduct) => p.variants.some((v) => v.available);

function productJsonLd(p: CatalogProduct, input: BuildInput, win: Window | null, images: string[]) {
  const s = input.store;
  const url = base(s.url) + productPath(p);
  return {
    "@context": "https://schema.org",
    "@type": "Product",
    name: p.title,
    description: p.seo.description ?? p.content.description ?? p.title,
    image: images,
    sku: p.variants[0]?.sku,
    url,
    // No aggregateRating or review: we only ever show real reviews, and there are none yet.
    offers: p.variants.map((v) => ({
      "@type": "Offer",
      sku: v.sku,
      price: (v.priceCents / 100).toFixed(2),
      priceCurrency: s.currency,
      availability: v.available ? "https://schema.org/InStock" : "https://schema.org/SoldOut",
      url,
      shippingDetails: win && {
        "@type": "OfferShippingDetails",
        shippingRate: { "@type": "MonetaryAmount", value: "0", currency: s.currency },
        shippingDestination: { "@type": "DefinedRegion", addressCountry: "US" },
        deliveryTime: {
          "@type": "ShippingDeliveryTime",
          handlingTime: { "@type": "QuantitativeValue", minValue: 0, maxValue: input.handlingDays, unitCode: "DAY" },
          transitTime: { "@type": "QuantitativeValue", minValue: win.min - input.handlingDays, maxValue: win.max - input.handlingDays, unitCode: "DAY" },
        },
      },
      hasMerchantReturnPolicy: {
        "@type": "MerchantReturnPolicy",
        applicableCountry: "US",
        returnPolicyCategory: "https://schema.org/MerchantReturnFiniteReturnWindow",
        merchantReturnDays: s.returnDays,
        returnMethod: "https://schema.org/ReturnByMail",
      },
    })),
  };
}

function productPage(p: CatalogProduct, input: BuildInput): string {
  const s = input.store;
  const c = p.content ?? {};
  const images = (c.images ?? []).map(safeUrl).filter((u): u is string => u !== null).slice(0, 8);
  const win = deliveryWindow(p, input.handlingDays);
  const tiers = commonTiers(p, input);
  const available = isAvailable(p);
  const first = p.variants.find((v) => v.available) ?? p.variants[0]!;
  const compare = first.compareAtCents && first.compareAtCents > first.priceCents ? first.compareAtCents : null;
  const title = p.seo.title ?? `${p.title} | ${s.name}`;
  const description = p.seo.description ?? c.description?.slice(0, 160);

  const variantPicker =
    p.variants.length > 1
      ? `<label for="sku">Option</label><select id="sku" name="sku">${p.variants
          .map((v) => `<option value="${esc(v.sku)}" data-sku="${esc(v.sku)}" data-price="${v.priceCents}" data-available="${v.available ? 1 : 0}"${v === first ? " selected" : ""}>${esc(optionLabel(v))} · ${esc(money(v.priceCents, s.currency))}${v.available ? "" : " (sold out)"}</option>`)
          .join("")}</select>`
      : "";
  const single = p.variants.length === 1 ? ` data-sku="${esc(first.sku)}" data-price="${first.priceCents}" data-available="${first.available ? 1 : 0}"` : "";

  const tierChoices = tiers.length
    ? `<div class="tiers" role="radiogroup" aria-label="Quantity">
<label class="tier"><span><input type="radio" name="qty" value="1" checked>Buy 1</span><span class="muted">${esc(money(first.priceCents, s.currency))}</span></label>
${tiers.map((t) => {
  const unit = offeredTiers(first.priceCents, first.landedCents, [t], input.rules)[0]?.unitPriceCents ?? first.priceCents;
  return `<label class="tier"><span><input type="radio" name="qty" value="${t.qty}">Buy ${t.qty}</span><span class="ok">${esc(money(unit, s.currency))} each, save ${pct(t.pctOff)}</span></label>`;
}).join("\n")}
</div>`
    : `<input type="hidden" name="qty" value="1">`;

  const promise = win
    ? `<div class="delivery" data-delivery data-min="${win.min}" data-max="${win.max}">
<strong>Free shipping.</strong> Estimated delivery <span data-delivery-dates>${win.min}–${win.max} days after you order</span>.
<div class="small muted">Ships within ${input.handlingDays} business days from our fulfillment partner's warehouse, then ${win.min - input.handlingDays}–${win.max - input.handlingDays} days in transit. If your order will not arrive within ${input.promiseShipDays} days, we email you before that date and you can cancel for a full refund.</div>
</div>`
    : "";

  const faq = [
    ...(c.faq ?? []),
    { q: "How long does shipping take?", a: win ? `Most orders arrive ${win.min}–${win.max} days after purchase. You get a tracking number by email as soon as it ships.` : "You get a tracking number by email as soon as your order ships." },
    { q: "Can I return it?", a: `Yes. You can return it within ${s.returnDays} days of delivery. See our returns policy for details.` },
  ];

  const body = `<div class="pdp">
<div class="gallery">${images[0] ? `<img src="${esc(images[0])}" alt="${esc(p.title)}" width="800" height="800" fetchpriority="high">` : ""}
${images.length > 1 ? `<div class="thumbs">${images.slice(1).map((u, i) => `<img src="${esc(u)}" alt="${esc(`${p.title}, photo ${i + 2}`)}" width="64" height="64" loading="lazy">`).join("")}</div>` : ""}</div>
<div>
<h1>${esc(c.headline ?? p.title)}</h1>
<p class="price">${esc(money(first.priceCents, s.currency))}${compare ? `<span class="compare">${esc(money(compare, s.currency))}</span>` : ""}</p>
${available ? "" : `<p class="soldout">Sold out right now.</p>`}
<form data-add data-product="${esc(p.id)}"${single}>
${variantPicker}
${tierChoices}
${promise}
<button type="submit"${available ? "" : " disabled"}>${available ? "Add to cart" : "Sold out"}</button>
</form>
${available ? "" : `<form data-waitlist><label for="wl">Email me when it is back</label><input id="wl" name="email" type="email" required autocomplete="email"><input type="hidden" name="productId" value="${esc(p.id)}"><p></p><button type="submit">Notify me</button><p data-out class="small"></p></form>`}
<div class="trust"><span>Secure checkout by Stripe. We never see your card number.</span><span>${s.returnDays}-day returns.</span><span>Questions? <a href="/support/">Contact us</a>, a person replies.</span></div>
</div></div>
${c.description ? `<h2>About this product</h2><p>${esc(c.description)}</p>` : ""}
${c.bullets?.length ? `<ul class="bullets">${c.bullets.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>` : ""}
${c.specs && Object.keys(c.specs).length ? `<h2>Details</h2><table>${Object.entries(c.specs).map(([k, v]) => `<tr><th align="left">${esc(k)}</th><td>${esc(v)}</td></tr>`).join("")}</table>` : ""}
<h2>Questions</h2>
${faq.map((f) => `<details><summary>${esc(f.q)}</summary><p>${esc(f.a)}</p></details>`).join("\n")}`;

  const faqLd = { "@context": "https://schema.org", "@type": "FAQPage", mainEntity: faq.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })) };
  const head = `<script type="application/ld+json">${jsonScript(productJsonLd(p, input, win, images))}</script>
<script type="application/ld+json">${jsonScript(faqLd)}</script>
${images[0] ? `<meta property="og:image" content="${esc(images[0])}">` : ""}<meta property="og:type" content="product">`;
  return layout(s, { title, description, path: productPath(p), body, head });
}

function homePage(input: BuildInput, products: CatalogProduct[]): string {
  const s = input.store;
  const cards = products
    .map((p) => {
      const img = safeUrl(p.content?.images?.[0]);
      return `<a class="card" href="${esc(productPath(p))}">${img ? `<img src="${esc(img)}" alt="${esc(p.title)}" width="400" height="400" loading="lazy">` : ""}<div class="body"><div>${esc(p.title)}</div><div class="price">${esc(money(lowestPrice(p), s.currency))}${new Set(p.variants.map((v) => v.priceCents)).size > 1 ? " and up" : ""}</div>${isAvailable(p) ? "" : '<div class="soldout small">Sold out</div>'}</div></a>`;
    })
    .join("\n");
  const body = `<h1>${esc(s.name)}</h1>
<p class="muted">Free shipping in the US. ${s.returnDays}-day returns. Tracking on every order.</p>
${products.length ? `<div class="grid">${cards}</div>` : `<p>New products are coming soon.</p><form data-waitlist><label for="wl">Get an email when we launch</label><input id="wl" name="email" type="email" required autocomplete="email"><p></p><button type="submit">Notify me</button><p data-out class="small"></p></form>`}`;
  const org = { "@context": "https://schema.org", "@type": "Organization", name: s.name, url: base(s.url), email: s.supportEmail };
  return layout(s, { title: s.name, description: `${s.name}: free US shipping, ${s.returnDays}-day returns.`, path: "/", body, head: `<script type="application/ld+json">${jsonScript(org)}</script>` });
}

function simplePages(input: BuildInput): [string, string][] {
  const s = input.store;
  const page = (path: string, title: string, body: string, noindex = false): [string, string] => [`${path}index.html`, layout(s, { title: `${title} | ${s.name}`, path, body, noindex })];
  return [
    page("/cart/", "Your cart", `<h1>Your cart</h1>
<p data-cart-empty>Your cart is empty. <a href="/">Keep shopping</a>.</p>
<table class="cart" data-cart><tbody></tbody></table>
<p><strong>Total: <span data-cart-total>$0.00</span></strong> <span class="small muted">Free shipping. Sales tax, if any, is shown at checkout.</span></p>
<div class="notice" data-cart-msg hidden><p></p>
<form data-waitlist hidden><label for="wl">Email me when ordering opens again</label><input id="wl" name="email" type="email" required autocomplete="email"><p></p><button type="submit">Notify me</button><p data-out class="small"></p></form></div>
<button type="button" data-checkout disabled>Checkout</button>
<p class="small muted">You will pay on Stripe's secure checkout page.</p>`, true),
    page("/thanks/", "Thank you", `<div data-thanks><h1>Thank you for your order</h1>
<p data-order-line hidden>Your order number is <strong data-order-code></strong>. Keep it to track your order.</p>
<p>We email your tracking number as soon as your order ships.</p>
<p>Check its status any time on the <a href="/track/">order tracking page</a>.</p></div>`, true),
    page("/track/", "Track your order", `<h1>Track your order</h1>
<form data-track class="prose"><label for="code">Order number</label><input id="code" name="code" required maxlength="20" autocomplete="off">
<label for="em">Email used at checkout</label><input id="em" name="email" type="email" required autocomplete="email"><p></p>
<button type="submit">Check status</button><p data-out></p></form>`),
    page("/support/", "Contact us", `<h1>Contact us</h1>
<p>A person reads every message. For order status, include your order number for an instant answer.</p>
<form data-support class="prose"><label for="em">Your email</label><input id="em" name="email" type="email" required autocomplete="email">
<label for="code">Order number (optional)</label><input id="code" name="code" maxlength="20" autocomplete="off">
<label for="msg">Message</label><textarea id="msg" name="message" rows="6" required maxlength="4000"></textarea><p></p>
<button type="submit">Send</button><p data-out></p></form>
<p class="small muted">Or email <a href="mailto:${esc(s.supportEmail)}">${esc(s.supportEmail)}</a>.</p>`),
    ...policyPages(input).map(([path, title, body]) => page(path, title, `<div class="prose"><h1>${esc(title)}</h1>${body}<p class="small muted">Last updated ${esc(input.builtAt.toISOString().slice(0, 10))}.</p></div>`)),
  ];
}

/**
 * Policy text generated from the store's real settings, so the promises shown match what the
 * system enforces. A starting point for Jake to review, not legal advice.
 */
function policyPages(input: BuildInput): [string, string, string][] {
  const s = input.store;
  const e = (x: string) => esc(x);
  const mail = `<a href="mailto:${e(s.supportEmail)}">${e(s.supportEmail)}</a>`;
  return [
    ["/policies/shipping/", "Shipping policy", `<p>We ship to addresses in the United States only. Shipping is free.</p>
<p>Orders leave our fulfillment partner's warehouse within ${input.handlingDays} business days. Each product page shows its estimated delivery window, based on the carrier's current transit times. Every order gets a tracking number by email when it ships.</p>
<p>If we cannot ship your order in time to arrive within ${input.promiseShipDays} days of purchase, we will email you before that date. You can then agree to the new date or cancel for a full refund. If we do not hear from you, we cancel and refund the order in full.</p>
<p>Questions: ${mail}.</p>`],
    ["/policies/returns/", "Returns and refunds", `<p>You can return any item within ${s.returnDays} days of delivery. Email ${mail} with your order number and we will send return instructions.</p>
<p>If an item arrives damaged, defective or wrong, we refund or replace it at no cost to you, including return shipping. Please send a photo so we can resolve it quickly.</p>
<p>For other returns, the item must be unused and in its original packaging. Refunds go back to your original payment method within 5 business days of the return arriving.</p>
<p>If your order never arrives, contact us and we will refund it in full.</p>`],
    ["/policies/privacy/", "Privacy policy", `<p>${e(s.legalName)} ("we") collects only what we need to deliver your order: your name, email, phone number and shipping address. Payments are processed by Stripe; we never see or store your card number.</p>
<p>We share your name, address and phone number with our fulfillment partner and the shipping carrier, only to deliver your order. We use your email to send order and tracking updates. We send marketing email only if you opt in, and every marketing email has an unsubscribe link.</p>
<p>We do not sell your personal information. To see, correct or delete your data, email ${mail}.</p>`],
    ["/policies/terms/", "Terms of service", `<p>This store is operated by ${e(s.legalName)}, ${e(s.businessAddress)}.</p>
<p>Prices are in US dollars and are confirmed at checkout. If an item becomes unavailable after you order, we refund you in full. We may refuse or cancel an order we cannot fulfil, and we refund any payment for it.</p>
<p>Our shipping and returns policies are part of these terms. Contact: ${mail}.</p>`],
  ];
}

/** Builds the whole static site. Pure: the CLI does the database reads and file writes. */
export function buildSite(input: BuildInput): Site {
  const site: Site = new Map();
  const products = input.products.filter((p) => p.variants.length > 0);
  site.set("index.html", homePage(input, products));
  for (const p of products) site.set(`${productPath(p).slice(1)}index.html`, productPage(p, input));
  for (const [path, html] of simplePages(input)) site.set(path.slice(1), html);

  // Display-only prices for the cart. The API recomputes everything at checkout.
  const catalog: Record<string, unknown> = {};
  for (const p of products) {
    for (const v of p.variants) {
      catalog[v.sku] = {
        title: p.variants.length > 1 ? `${p.title} (${optionLabel(v)})` : p.title,
        url: productPath(p),
        price: v.priceCents,
        available: v.available,
        tiers: offeredTiers(v.priceCents, v.landedCents, input.bundleTiers, input.rules).map((t) => ({ qty: t.qty, unit: t.unitPriceCents })),
      };
    }
  }
  site.set("assets/catalog.json", JSON.stringify(catalog));
  site.set("assets/site.css", CSS.trim());
  site.set("assets/app.js", JS.trim());

  const root = base(input.store.url);
  const indexable = ["/", ...products.map(productPath), "/track/", "/support/", "/policies/shipping/", "/policies/returns/", "/policies/privacy/", "/policies/terms/"];
  site.set(
    "sitemap.xml",
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${indexable.map((u) => `<url><loc>${esc(root + u)}</loc><lastmod>${input.builtAt.toISOString().slice(0, 10)}</lastmod></url>`).join("\n")}\n</urlset>\n`,
  );
  site.set("robots.txt", `User-agent: *\nDisallow: /cart/\nDisallow: /thanks/\nSitemap: ${root}/sitemap.xml\n`);
  // Cloudflare Pages headers: cache assets briefly (prices change), basic hardening.
  site.set(
    "_headers",
    `/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: strict-origin-when-cross-origin\n  X-Frame-Options: DENY\n  Content-Security-Policy: default-src 'self'; img-src 'self' https: data:; script-src 'self' 'unsafe-inline'; style-src 'self'; connect-src 'self' ${new URL(input.store.apiUrl).origin}; frame-ancestors 'none'; base-uri 'self'; form-action 'self'\n/assets/*\n  Cache-Control: public, max-age=300\n`,
  );
  return site;
}
