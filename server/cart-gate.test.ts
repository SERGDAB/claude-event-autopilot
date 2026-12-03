// Plain script: npx tsx server/cart-gate.test.ts
let fails = 0;
import { isCartRemoval } from './gate.js';
const t = (n: string, ok: boolean) => { console.log(ok ? 'PASS' : 'FAIL', n); if (!ok) fails++; };
t('trash icon in cart', isCartRemoval('Trash icon to remove the Delta Reign booster from the cart'));
t('fjern fra handlekurv', isCartRemoval('Fjern fra handlekurven'));
t('delete account is not', !isCartRemoval('Delete account and cart'));
t('remove order is not', !isCartRemoval('Remove order from cart history and pay'));
t('plain delete is not', !isCartRemoval('Delete repository'));
process.exit(fails ? 1 : 0);
