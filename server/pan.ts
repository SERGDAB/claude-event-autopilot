// Card numbers (PANs) anywhere in text: any 13-19 digit run, optionally grouped with single spaces or dashes, that passes
// the Luhn check is replaced. Catches cards the user typed by hand (handoff mode), which the wallet never saw. (P2)
const CANDIDATE = /(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-]|\s\d)/g;

export function luhn(digits: string): boolean {
  let sum = 0, alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (alt) { d *= 2; if (d > 9) d -= 9; }
    sum += d; alt = !alt;
  }
  return sum % 10 === 0;
}

export function scrubPans(s: string, mask = '••••'): string {
  if (typeof s !== 'string' || s.length < 13 || !/\d{4}/.test(s.replace(/[ -]/g, ''))) return s;
  return s.replace(CANDIDATE, (m) => {
    const d = m.replace(/[ -]/g, '');
    if (d.length < 13 || d.length > 19 || /^(\d)\1+$/.test(d) || !luhn(d)) return m;
    return `${mask} ${d.slice(-4)}`;
  });
}
