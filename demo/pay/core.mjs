// DemoPay core: pure card checks, shared by the payment iframe (pay/index.html) and demo/pay.test.mjs.
// Test cards only. Nothing here stores or sends card data anywhere.

export const TEST_CARDS = {
  '4242424242424242': 'success',
  '4000000000003220': 'challenge', // 3-D Secure: the cardholder approves in the bank app
  '4000000000000002': 'declined',
};

export const digits = (s) => String(s ?? '').replace(/\D/g, '');

export function luhn(number) {
  const d = digits(number);
  if (d.length < 12 || d.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

export function brand(number) {
  const d = digits(number);
  if (/^4/.test(d)) return 'Visa';
  if (/^(5[1-5]|2[2-7])/.test(d)) return 'Mastercard';
  if (/^3[47]/.test(d)) return 'Amex';
  return 'Card';
}

/** "MM/YY" (also "MM / YY", "MMYY"). Valid through the last day of that month. */
export function parseExpiry(value, now = new Date()) {
  const m = String(value ?? '').trim().match(/^(\d{1,2})\s*\/?\s*(\d{2})$/);
  if (!m) return { ok: false, error: 'Enter the expiry date as MM/YY' };
  const month = Number(m[1]);
  const year = 2000 + Number(m[2]);
  if (month < 1 || month > 12) return { ok: false, error: 'Expiry month must be 01-12' };
  const endOfMonth = new Date(year, month, 1); // first moment after the expiry month
  if (endOfMonth <= now) return { ok: false, error: 'This card has expired' };
  return { ok: true, month, year };
}

export function validCvc(cvc, number) {
  const len = brand(number) === 'Amex' ? 4 : 3;
  return (len === 4 ? /^\d{4}$/ : /^\d{3}$/).test(String(cvc ?? '').trim());
}

/** Field errors keyed by field ("number" | "exp" | "cvc" | "name"); empty object when all fields are valid. */
export function validate({ number, exp, cvc, name }, now = new Date()) {
  const errors = {};
  if (!luhn(number)) errors.number = 'Enter a valid card number';
  const e = parseExpiry(exp, now);
  if (!e.ok) errors.exp = e.error;
  if (!validCvc(cvc, number)) errors.cvc = brand(number) === 'Amex' ? 'CVC is 4 digits' : 'CVC is 3 digits';
  if (!String(name ?? '').trim()) errors.name = 'Enter the name on the card';
  return errors;
}

/** What DemoPay's "bank" does with a valid card: success | challenge | declined. Unknown cards are declined. */
export function outcome(number) {
  return TEST_CARDS[digits(number)] ?? 'declined';
}

export function formatAmount(amount, currency) {
  const n = Number(amount);
  const shown = Number.isInteger(n) ? String(n) : n.toFixed(2);
  return String(currency).toUpperCase() === 'NOK' ? `${shown} kr` : `${shown} ${String(currency).toUpperCase()}`;
}

/** Only these fields ever leave the iframe. */
export function publicResult(number) {
  const d = digits(number);
  return { ok: true, last4: d.slice(-4), brand: brand(d) };
}
