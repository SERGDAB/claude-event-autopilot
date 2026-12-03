// Plain script: npx tsx server/totals.test.ts
import { totalSlips } from './internal-tools.js';
let fails = 0;
const t = (name: string, ok: boolean) => { console.log(ok ? 'PASS' : 'FAIL', name); if (!ok) fails++; };
t('catches the live slip', totalSlips({ shop: 'kortkongen', item_price: 69, shipping: 39, would_be_total: 128 }).length === 1);
t('accepts a correct total', totalSlips({ item_price: 89, shipping: 39, total: 128 }).length === 0);
t('checks nested compare lists', totalSlips({ compared: [{ shop: 'a', price: 79, shipping: 129, total: 208 }, { shop: 'b', price: 89, shipping: 39, total: 130 }] }).length === 1);
t('qty counted', totalSlips({ price: 50, qty: 2, shipping: 10, total: 110 }).length === 0);
t('fees skip the check', totalSlips({ price: 50, shipping: 10, fee: 5, total: 65 }).length === 0);
t('non-shopping data ignored', totalSlips({ title: 'Example Domain' }).length === 0);
process.exit(fails ? 1 : 0);
