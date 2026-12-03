// P2 B3: read_product. What a product page says about name, price and stock, from structured data first (schema.org
// JSON-LD Product/Offer, Open Graph / microdata price metas), plus what the user would actually see: the visible price
// and the primary buy button's state from the accessibility tree. When they disagree (a "misleading stock badge"),
// the visible button wins and the result says so.
//
// Pure parts (extractJsonLd, metaPrice, parseAria) are fixture-tested in product.test.ts. readProduct(page) reads a live
// page without running scripts in the page's own world (page.content() and ariaSnapshot() only).
import type { Page, Locator } from 'playwright-core';

export interface LdProduct {
  name?: string; sku?: string; gtin?: string; brand?: string; url?: string;
  price?: number; currency?: string; availability?: string; shipping?: { price?: number; currency?: string };
  variants?: number;
}

const clip = (s: unknown, n = 140) => {
  if (s === undefined || s === null) return undefined;
  const v = String(s).replace(/\s+/g, ' ').trim();
  return v ? (v.length > n ? v.slice(0, n - 1) + '…' : v) : undefined;
};
const num = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v !== 'string') return undefined;
  const s = v.replace(/\s/g, '').replace(/[^\d.,-]/g, '');
  if (!s) return undefined;
  // "1.299,00" / "1,299.00" / "299,-" / "89"
  const norm = /,\d{1,2}$/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,(?=\d{3}\b)/g, '').replace(/,-?$/, '').replace(/,/g, '');
  const n = Number(norm);
  return Number.isFinite(n) ? n : undefined;
};
const types = (o: Record<string, unknown>) => ([] as unknown[]).concat(o['@type'] ?? []).map((t) => String(t).replace(/^.*[/#]/, ''));
const availabilityOf = (v: unknown) => clip(v === undefined ? undefined : String(v).replace(/^https?:\/\/schema\.org\//i, '').replace(/^schema:/i, ''), 40);

function firstOffer(offers: unknown): Record<string, unknown> | undefined {
  const list = ([] as unknown[]).concat(offers ?? []).filter((x): x is Record<string, unknown> => !!x && typeof x === 'object');
  // prefer an in-stock offer with a price
  return list.find((o) => /InStock/i.test(String(o.availability ?? '')) && (o.price ?? o.lowPrice) !== undefined)
    ?? list.find((o) => (o.price ?? o.lowPrice ?? (o.priceSpecification as any)?.price) !== undefined) ?? list[0];
}

function fromProduct(p: Record<string, unknown>): LdProduct {
  const out: LdProduct = {};
  out.name = clip(p.name);
  out.sku = clip(p.sku ?? p.mpn, 60);
  out.gtin = clip(p.gtin13 ?? p.gtin ?? p.gtin14 ?? p.gtin12 ?? p.gtin8, 20);
  const brand = p.brand && typeof p.brand === 'object' ? (p.brand as Record<string, unknown>).name : p.brand;
  out.brand = clip(brand, 60);
  out.url = clip(p.url, 300);
  let offer = firstOffer(p.offers);
  // AggregateOffer with nested offers
  if (offer && types(offer).includes('AggregateOffer') && offer.offers) offer = firstOffer(offer.offers) ?? offer;
  if (offer) {
    const spec = offer.priceSpecification as Record<string, unknown> | undefined;
    out.price = num(offer.price ?? offer.lowPrice ?? spec?.price);
    out.currency = clip(offer.priceCurrency ?? spec?.priceCurrency, 8);
    out.availability = availabilityOf(offer.availability);
    const ship = ([] as unknown[]).concat(offer.shippingDetails ?? [])[0] as Record<string, unknown> | undefined;
    const rate = ship?.shippingRate as Record<string, unknown> | undefined;
    if (rate) out.shipping = { price: num(rate.value ?? rate.price), currency: clip(rate.currency ?? rate.priceCurrency, 8) };
  }
  for (const k of Object.keys(out) as (keyof LdProduct)[]) if (out[k] === undefined) delete out[k];
  return out;
}

/** All schema.org Products in an HTML document's JSON-LD (Product, ProductGroup variants, @graph, arrays). */
export function extractJsonLd(html: string): LdProduct[] {
  const out: LdProduct[] = [];
  const re = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  const visit = (x: unknown, depth: number) => {
    if (depth > 6 || !x || typeof x !== 'object') return;
    if (Array.isArray(x)) { for (const y of x) visit(y, depth + 1); return; }
    const o = x as Record<string, unknown>;
    const t = types(o);
    if (t.includes('ProductGroup')) {
      const variants = ([] as unknown[]).concat(o.hasVariant ?? []).filter((v) => v && typeof v === 'object') as Record<string, unknown>[];
      const base = fromProduct(o);
      const pick = variants.map(fromProduct).find((v) => /InStock/i.test(v.availability ?? '')) ?? (variants[0] ? fromProduct(variants[0]) : undefined);
      out.push({ ...base, ...(pick ?? {}), name: base.name ?? pick?.name, ...(variants.length ? { variants: variants.length } : {}) });
      return;
    }
    if (t.includes('Product') || (t.includes('IndividualProduct'))) { out.push(fromProduct(o)); return; }
    if (o['@graph']) visit(o['@graph'], depth + 1);
    if (o.mainEntity) visit(o.mainEntity, depth + 1);
    if (o.itemListElement) visit(([] as unknown[]).concat(o.itemListElement).map((i) => (i as any)?.item ?? i), depth + 1);
  };
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const raw = m[1].trim().replace(/^<!--|-->$/g, '');
    let j: unknown;
    try { j = JSON.parse(raw); } catch {
      try { j = JSON.parse(raw.replace(/[\u0000-\u001f]+/g, ' ')); } catch { continue; } // stray newlines in strings
    }
    visit(j, 0);
  }
  return out.filter((p) => Object.keys(p).length);
}

/** Open Graph / product / microdata price metas. */
export function metaPrice(html: string): { price?: number; currency?: string; availability?: string } {
  const meta = (names: string[]) => {
    for (const n of names) {
      const a = new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${n}["'][^>]*content=["']([^"']*)["']`, 'i').exec(html)
        ?? new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name|itemprop)=["']${n}["']`, 'i').exec(html);
      if (a) return a[1];
    }
    return undefined;
  };
  const out: { price?: number; currency?: string; availability?: string } = {};
  const p = num(meta(['product:price:amount', 'og:price:amount', 'price']));
  if (p !== undefined) out.price = p;
  const c = clip(meta(['product:price:currency', 'og:price:currency', 'priceCurrency']), 8);
  if (c) out.currency = c;
  const av = availabilityOf(meta(['product:availability', 'og:availability', 'availability']));
  if (av) out.availability = av;
  return out;
}

// ---------------------------------------------------------------- visible state (aria snapshot)

const BUY = /\badd\b.{0,80}?\bto (the )?(cart|bag|basket)\b|^add to|buy( now| it)?\b|kjøp|legg\b.{0,80}?\bi (handle)?kurv|handlekurv|lägg i (varu)?korgen|köp|læg i kurv|tilføj til kurv|in den warenkorb|kaufen|ajouter au panier|acheter|pre-?order|forhåndsbestill|sold out|utsolgt|slutsåld|udsolgt|ausverkauft|épuisé|out of stock|ikke på lager|notify me|varsle meg|bevaka/i;
const SOLD = /sold out|utsolgt|slutsåld|udsolgt|ausverkauft|épuisé|out of stock|ikke på lager|ej i lager|not available|unavailable|notify me|varsle meg|kun i butikk|only in store/i;
const PRICE = /(?:(?:kr|nok|sek|dkk|€|eur|\$|usd|£|gbp)\s?\d[\d\s.,]*(?:,-)?|\d[\d\s.,]*(?:,-)?\s?(?:kr|nok|sek|dkk|€|eur|usd|gbp|,-)(?![a-z]))/gi;

export interface AriaButton { text: string; enabled: boolean }
/** Buttons and prices from a Playwright aria snapshot (YAML-ish lines like `- button "Add to cart" [disabled]`). */
export function parseAria(yaml: string): { buttons: AriaButton[]; prices: string[]; headings: string[] } {
  const buttons: AriaButton[] = [];
  const prices = new Set<string>();
  const headings: string[] = [];
  for (const line of yaml.split(/\r?\n/)) {
    const b = /^\s*-\s*(button|link)\s+"((?:[^"\\]|\\.)*)"(.*)$/.exec(line);
    if (b && (b[1] === 'button' || BUY.test(b[2]))) buttons.push({ text: clip(b[2].replace(/\\"/g, '"'), 80) ?? '', enabled: !/\[disabled\]/.test(b[3]) });
    const h = /^\s*-\s*heading\s+"((?:[^"\\]|\\.)*)"/.exec(line);
    if (h) headings.push(clip(h[1], 120)!);
    const textPart = line.replace(/^\s*-\s*/, '');
    for (const m of textPart.matchAll(PRICE)) { const p = m[0].replace(/\s+/g, ' ').trim(); if (/\d/.test(p) && prices.size < 6) prices.add(p); }
  }
  return { buttons, prices: [...prices], headings };
}

/** The primary buy button: the first one that looks like buy / add-to-cart / sold-out, else none. */
export function primaryButton(buttons: AriaButton[]): AriaButton | undefined {
  return buttons.find((b) => BUY.test(b.text));
}

export interface ProductRead {
  url: string;
  source: 'jsonld' | 'meta' | 'visible' | 'none';
  product?: LdProduct;
  visible: { name?: string; prices: string[]; button?: AriaButton; scope: 'item' | 'page' };
  inStock?: boolean;
  note?: string;
}

/** Combine structured data and the visible state into one verdict. Pure. */
export function combine(url: string, ld: LdProduct | undefined, meta: ReturnType<typeof metaPrice>, visible: ProductRead['visible']): ProductRead {
  const product = ld ?? (meta.price !== undefined ? { price: meta.price, currency: meta.currency, availability: meta.availability } : undefined);
  const source: ProductRead['source'] = ld ? 'jsonld' : meta.price !== undefined ? 'meta' : visible.button || visible.prices.length ? 'visible' : 'none';
  const ldStock = product?.availability ? /InStock|LimitedAvailability|OnlineOnly|PreOrder|BackOrder/i.test(product.availability) && !/OutOfStock|SoldOut|Discontinued|InStoreOnly/i.test(product.availability) : undefined;
  const btn = visible.button;
  const btnStock = btn ? btn.enabled && !SOLD.test(btn.text) : undefined;
  const inStock = btnStock ?? ldStock;
  let note: string | undefined;
  if (btnStock !== undefined && ldStock !== undefined && btnStock !== ldStock)
    note = `Structured data says ${product?.availability} but the visible button is "${btn!.text}" (${btn!.enabled ? 'enabled' : 'disabled'}); trusting the button.`;
  if (btn === undefined && ldStock !== undefined) note = 'No buy button found; stock is from structured data only. Check the page before buying.';
  if (inStock === undefined) note = 'Could not tell stock: no structured data and no buy button. Read the page (it may need a variant or size chosen first).';
  return { url, source, ...(product ? { product } : {}), visible, ...(inStock !== undefined ? { inStock } : {}), ...(note ? { note } : {}) };
}

const withTimeout = <T>(p: Promise<T>, ms: number, fallback: T) =>
  Promise.race([p.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), ms))]);

/** The smallest element holding `name` and a button (a product card on a listing page), or null. */
async function itemScope(page: Page, name: string): Promise<Locator | null> {
  const cands = page.locator('article, li, section, [class*="product" i], [class*="card" i], [class*="item" i], div')
    .filter({ hasText: name })
    .filter({ has: page.getByRole('button') });
  const n = await withTimeout(cands.count(), 3000, 0);
  if (!n) return null;
  return cands.nth(n - 1); // document order puts ancestors first: the last match is the innermost
}

/** Read the product on a live page. `name` narrows to one product on a listing page. */
export async function readProduct(page: Page, name?: string): Promise<ProductRead> {
  const url = page.url();
  const html = await withTimeout(page.content(), 5000, '');
  const lds = extractJsonLd(html);
  const want = name?.toLowerCase();
  const ld = (want ? lds.find((p) => p.name?.toLowerCase().includes(want)) : undefined) ?? (want && lds.length > 1 ? undefined : lds[0]);
  const meta = metaPrice(html);
  let scope: 'item' | 'page' = 'page';
  let root: Locator = page.locator('main').first();
  if (name) { const item = await itemScope(page, name); if (item) { root = item; scope = 'item'; } }
  if (scope === 'page' && !(await withTimeout(root.count(), 2000, 0))) root = page.locator('body');
  const aria = await withTimeout(root.ariaSnapshot({ timeout: 4000 }), 5000, '');
  const parsed = parseAria(aria);
  const visible: ProductRead['visible'] = {
    ...(scope === 'item' ? { name: clip(name) } : parsed.headings[0] ? { name: parsed.headings[0] } : {}),
    prices: parsed.prices.slice(0, 3),
    ...(primaryButton(parsed.buttons) ? { button: primaryButton(parsed.buttons) } : {}),
    scope,
  };
  const out = combine(url, ld, ld ? {} : meta, visible);
  if (name && scope === 'page') out.note = [out.note, `"${clip(name, 60)}" was not found as its own item with a button; this is the whole page.`].filter(Boolean).join(' ');
  return out;
}
