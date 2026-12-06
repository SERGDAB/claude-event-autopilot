// P2 M5: where a saved card's values may be typed inside an iframe. Kept apart from
// browser-host.ts PAYMENT_FRAME on purpose: that list decides which pages never stream to the cockpit (privacy) and is
// broad by design (`^pay\.`, `^checkout\.`, any subdomain of a provider; over-matching only costs frames). Card entry is
// the opposite: a frame that is let in by mistake receives the card number, so this list is strict and exact.
//
// A card value may go into a child frame only when the frame's own URL is
//   - the approved shop's own site (the merchant or a subdomain of it), or
//   - one of the exact processor card-field origins below (https, exact host), or
//   - the local DemoPay provider used by demo/ and the evals (http://pay.localhost on any port), or
//   - a host the user added in their own terminal (`autopilot pay card-frame add <host>`, config.json, which the AI
//     cannot read or write).
// Anything else is refused (fail closed); the message says how the user can extend the list.

/** Exact card-field frame hosts of known processors (https only). Sources: each provider's hosted-fields docs. */
export const CARD_FRAME_HOSTS: readonly string[] = [
  // Stripe Elements / Checkout card fields (m.stripe.network and the other *.stripe.network hosts are telemetry and
  // 3-D Secure helpers, not card fields)
  'js.stripe.com',
  // Adyen secured fields (test, live and the regional live hosts)
  'checkoutshopper-test.adyen.com', 'checkoutshopper-live.adyen.com', 'checkoutshopper-live-us.adyen.com',
  'checkoutshopper-live-au.adyen.com', 'checkoutshopper-live-apse.adyen.com', 'checkoutshopper-live-in.adyen.com', 'checkoutshopper-live-nea.adyen.com',
  // Shopify checkout card fields
  'checkout.pci.shopifyinc.com', 'checkout.shopifycs.com',
  // Mollie Components
  'js.mollie.com',
  // Klarna payments widget
  'js.klarna.com', 'js.playground.klarna.com',
  // Nets / Nexi Easy Checkout
  'checkout.dibspayment.eu', 'test.checkout.dibspayment.eu',
  // Vipps MobilePay checkout
  'pay.vipps.no', 'pay-mt.vipps.no', 'checkout.vipps.no',
  // PayPal (advanced card fields)
  'www.paypal.com', 'www.sandbox.paypal.com',
  // Braintree hosted fields
  'assets.braintreegateway.com',
  // Checkout.com Frames / Flow
  'cdn.checkout.com', 'checkout-web-components.checkout.com',
  // Square Web Payments SDK
  'web.squarecdn.com', 'sandbox.web.squarecdn.com',
];

/** The local DemoPay provider (demo/serve.mjs, evals): http://pay.localhost:<any port>. */
const DEMOPAY_HOST = 'pay.localhost';

const norm = (h: string) => h.trim().toLowerCase().replace(/\.$/, '');

/** A user-added host as typed (`shop-pay.example.com`, or a URL): its exact hostname, or '' when it is not one. */
export function normalizeCardFrameHost(s: string): string {
  const raw = s.trim().toLowerCase();
  let host = raw;
  try { host = new URL(/^[a-z]+:\/\//.test(raw) ? raw : `https://${raw}`).hostname; } catch { return ''; }
  host = norm(host);
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) && !host.includes('*') ? host : '';
}

const siteMatches = (site: string, host: string) => {
  const s = norm(site).replace(/^www\./, '');
  const d = norm(host).replace(/^www\./, '');
  return !!s && !!d && (d === s || d.endsWith('.' + s));
};

/**
 * May a card value be typed into a field whose (child) frame has this URL, for a purchase approved on `merchant`?
 * `extra` = exact hosts the user added in their own terminal. Pure.
 */
export function isCardFrameUrl(frameUrl: string, merchant: string, extra: readonly string[] = []): boolean {
  let u: URL;
  try { u = new URL(frameUrl); } catch { return false; }
  const host = norm(u.hostname);
  if (!host) return false;
  // local DemoPay (demo shops, evals), only for a purchase on a local test shop
  if (u.protocol === 'http:' && host === DEMOPAY_HOST) return /(^|\.)localhost$|\.test$|^127\.\d+\.\d+\.\d+$/.test(norm(merchant));
  // the shop's own frames: same scheme rules as its page (a local test shop is http)
  if (siteMatches(merchant, host) && (u.protocol === 'https:' || (u.protocol === 'http:' && /(^|\.)localhost$|\.test$/.test(host)))) return true;
  if (u.protocol !== 'https:') return false;
  if (CARD_FRAME_HOSTS.includes(host)) return true;
  return extra.some((h) => normalizeCardFrameHost(h) === host);
}

/** The refusal for a frame that is not on the list (clear about what the user can do). */
export function cardFrameRefusal(frameUrl: string): string {
  let host = '';
  try { host = new URL(frameUrl).hostname; } catch { /* not a URL */ }
  return `Card details were not typed: this field is inside a frame from ${host || 'an unknown page'}, which is not the shop's own page and not a known payment provider's card form. ` +
    'Hand off with ask_user kind "payment" so the user types the card. (If the user trusts this payment provider, they can add it themselves in their own terminal: autopilot pay card-frame add <host>.)';
}

// ---------------------------------------------------------------- P2 T2: processor checkout pages
// A purchase approved for merchant M may continue on a processor's hosted checkout page P (server/purchase.ts, chain
// rule): the shop sends the browser there and the card is typed on P's own page. The list is exact (host equality,
// never a subdomain, scheme from the real URL):
//   - https://checkout.stripe.com (Stripe Checkout; https only, default port)
//   - http://checkout.pay.localhost:<any port> (the local fake Stripe Checkout of demo/ and the evals), only for a
//     purchase on a local test shop (*.localhost, *.test)
// Nothing else is a processor page, and nothing on this list is ever a merchant.

/** Stripe Checkout's hosted payment page. */
export const STRIPE_CHECKOUT_HOST = 'checkout.stripe.com';
/** The local fake Stripe Checkout (demo/processor, evals). */
export const LOCAL_CHECKOUT_HOST = 'checkout.pay.localhost';
/** The exact processor checkout hosts, by name. */
export const PROCESSOR_HOSTS: readonly string[] = [STRIPE_CHECKOUT_HOST, LOCAL_CHECKOUT_HOST];
/** Is this host name (no scheme) one of the processor checkout hosts? Exact. */
export const isProcessorHostName = (host: string | undefined): boolean => !!host && PROCESSOR_HOSTS.includes(norm(host));
/** A local test shop: the only merchants the local fake checkout may take a payment for. */
export const isLocalTestShop = (merchant: string): boolean => /(^|\.)localhost$|\.test$/.test(norm(merchant).replace(/^www\./, ''));
/** The name shown to the user ("paid on Stripe Checkout (checkout.stripe.com)"). */
export const processorName = (host: string): string => (isProcessorHostName(host) ? 'Stripe Checkout' : host);

/**
 * The exact processor checkout host of this page URL for a purchase on `merchant`, or null. Pure.
 * https://checkout.stripe.com/... (no other scheme or port); http://checkout.pay.localhost:<port>/... only when the
 * merchant is a local test shop. No credentials in the URL.
 */
export function processorHostOf(url: string, merchant: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.username || u.password) return null;
  const host = norm(u.hostname);
  if (host === STRIPE_CHECKOUT_HOST) return u.protocol === 'https:' && !u.port ? host : null;
  if (host === LOCAL_CHECKOUT_HOST) return u.protocol === 'http:' && isLocalTestShop(merchant) ? host : null;
  return null;
}

/**
 * May a card value go into a child frame of the processor page `processor`? Only the processor's own frames (same
 * exact host and scheme rule) and, on Stripe Checkout, Stripe's card-field host js.stripe.com. Not the general list
 * (CARD_FRAME_HOSTS, the shop's frames, hosts the user added): on P only P's own fields take the card. Pure.
 */
export function isProcessorCardFrameUrl(frameUrl: string, processor: string, merchant: string): boolean {
  if (processorHostOf(frameUrl, merchant) === processor) return true;
  let u: URL;
  try { u = new URL(frameUrl); } catch { return false; }
  return processor === STRIPE_CHECKOUT_HOST && u.protocol === 'https:' && !u.port && norm(u.hostname) === 'js.stripe.com';
}

/** The refusal for a card field in a frame that is not the processor page's own. */
export function processorFrameRefusal(frameUrl: string, processor: string): string {
  let host = '';
  try { host = new URL(frameUrl).hostname; } catch { /* not a URL */ }
  return `Card details were not typed: this field is inside a frame from ${host || 'an unknown page'}, not ${processorName(processor)}'s own card form (${processor}). ` +
    'Type the card only into the payment page\'s own fields, or hand off with ask_user kind "payment".';
}
