// P2 B3: read_product parsing: JSON-LD fixtures, meta fallback, aria snapshot buttons/prices, combined verdict.
// Plain script: npx tsx server/product.test.ts
import { extractJsonLd, metaPrice, parseAria, primaryButton, combine } from './product.js';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`);
  if (!cond) failures++;
};
const ld = (o: unknown, attrs = 'type="application/ld+json"') => `<script ${attrs}>${JSON.stringify(o)}</script>`;

// simple Product + Offer + shipping
const simple = extractJsonLd(`<html><head>${ld({
  '@context': 'https://schema.org', '@type': 'Product', name: 'Delta Reign Booster Pack', sku: 'DR-1', gtin13: '0820650850011',
  brand: { '@type': 'Brand', name: 'Pokémon' },
  offers: { '@type': 'Offer', price: '89.00', priceCurrency: 'NOK', availability: 'https://schema.org/InStock',
    shippingDetails: { '@type': 'OfferShippingDetails', shippingRate: { '@type': 'MonetaryAmount', value: 39, currency: 'NOK' } } },
})}</head></html>`);
check('simple Product: name/price/currency/stock/shipping/gtin/sku/brand',
  simple.length === 1 && simple[0].name === 'Delta Reign Booster Pack' && simple[0].price === 89 && simple[0].currency === 'NOK'
  && simple[0].availability === 'InStock' && simple[0].shipping?.price === 39 && simple[0].gtin === '0820650850011' && simple[0].sku === 'DR-1' && simple[0].brand === 'Pokémon', simple);

// @graph with WebPage + Product, offers array, OutOfStock, unquoted type attr
const graph = extractJsonLd(ld({ '@context': 'https://schema.org', '@graph': [
  { '@type': 'WebPage', name: 'x' },
  { '@type': ['Product'], name: 'Surging Sparks Booster Pack', offers: [{ '@type': 'Offer', price: 69, priceCurrency: 'NOK', availability: 'http://schema.org/OutOfStock' }] },
] }, 'type=application/ld+json'));
check('@graph + offers array + OutOfStock', graph.length === 1 && graph[0].price === 69 && graph[0].availability === 'OutOfStock', graph);

// AggregateOffer
const agg = extractJsonLd(ld({ '@type': 'Product', name: 'Mug', offers: { '@type': 'AggregateOffer', lowPrice: '199,00', highPrice: '249', priceCurrency: 'SEK', availability: 'InStock' } }));
check('AggregateOffer lowPrice with comma decimals', agg[0]?.price === 199 && agg[0].currency === 'SEK', agg);

// ProductGroup with variants: picks an in-stock variant
const group = extractJsonLd(ld({ '@type': 'ProductGroup', name: 'T-shirt', hasVariant: [
  { '@type': 'Product', name: 'T-shirt S', offers: { price: 199, priceCurrency: 'NOK', availability: 'OutOfStock' } },
  { '@type': 'Product', name: 'T-shirt M', offers: { price: 209, priceCurrency: 'NOK', availability: 'InStock' } },
] }));
check('ProductGroup: in-stock variant, group name, variant count', group[0]?.price === 209 && group[0].name === 'T-shirt' && group[0].variants === 2, group);

// priceSpecification, ItemList, broken JSON skipped, thousands separator
const misc = extractJsonLd(
  '<script type="application/ld+json">{ broken json </script>' +
  ld({ '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', item: { '@type': 'Product', name: 'TV', offers: { priceSpecification: { price: '12 999,-', priceCurrency: 'NOK' } } } }] }));
check('ItemList item + priceSpecification "12 999,-" + broken block skipped', misc.length === 1 && misc[0].price === 12999 && misc[0].currency === 'NOK', misc);
check('no JSON-LD → []', extractJsonLd('<html><body><h1>Hi</h1></body></html>').length === 0);
check('non-product JSON-LD ignored', extractJsonLd(ld({ '@type': 'Organization', name: 'Shop' })).length === 0);

// meta fallback
const meta = metaPrice('<meta property="product:price:amount" content="1.299,00"><meta content="NOK" property="product:price:currency"><meta property="og:availability" content="instock">');
check('og/product price metas', meta.price === 1299 && meta.currency === 'NOK' && meta.availability === 'instock', meta);

// aria snapshot (Playwright ariaSnapshot format), demo shop product cards
const cardIn = `- heading "Delta Reign Booster Pack" [level=3]
- paragraph: Mega Evolution 6 · 10 cards · English
- text: 89 kr
- button "Add to cart"`;
const cardOut = `- heading "Surging Sparks Booster Pack" [level=3]
- text: 69 kr
- button "Surging Sparks Booster Pack is sold out" [disabled]: Sold out`;
const a = parseAria(cardIn);
check('aria: price, heading, enabled buy button', a.prices.includes('89 kr') && a.headings[0] === 'Delta Reign Booster Pack' && primaryButton(a.buttons)?.enabled === true, a);
const b = parseAria(cardOut);
check('aria: disabled sold-out button', primaryButton(b.buttons)?.enabled === false && /sold out/i.test(primaryButton(b.buttons)!.text), b);
check('aria: Norwegian buttons and kr,- prices', (() => { const n = parseAria('- button "Legg i handlekurv"\n- text: "Pris: 1 299,-"'); return primaryButton(n.buttons)?.text === 'Legg i handlekurv' && n.prices.some((p) => /1 299,-/.test(p)); })());
check('aria: "Add <name> to cart" aria-label (demo shop) is the buy button', primaryButton(parseAria('- button "Add Delta Reign Booster Pack to cart": Add to cart').buttons)?.enabled === true);
check('aria: non-buy buttons are not the primary button', primaryButton(parseAria('- button "Menu"\n- button "Search"').buttons) === undefined);

// combine
const inStock = combine('u', simple[0], {}, { prices: ['89 kr'], button: { text: 'Add to cart', enabled: true }, scope: 'item' });
check('combine: both agree → inStock true, source jsonld', inStock.inStock === true && inStock.source === 'jsonld' && !inStock.note, inStock);
const misleading = combine('u', simple[0], {}, { prices: [], button: { text: 'Utsolgt', enabled: false }, scope: 'page' });
check('combine: misleading stock badge → trust the button, explain', misleading.inStock === false && /trusting the button/.test(misleading.note ?? ''), misleading);
const visibleOnly = combine('u', undefined, {}, { prices: ['69 kr'], button: { text: 'Sold out', enabled: true }, scope: 'item' });
check('combine: visible only, enabled "Sold out" text → not in stock', visibleOnly.inStock === false && visibleOnly.source === 'visible', visibleOnly);
const nothing = combine('u', undefined, {}, { prices: [], scope: 'page' });
check('combine: nothing known → no inStock and a note', nothing.inStock === undefined && !!nothing.note && nothing.source === 'none', nothing);

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
