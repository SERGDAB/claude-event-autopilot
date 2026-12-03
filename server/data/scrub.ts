// C2 (M4): the privacy scrubber for trajectory records. Everything that goes into data/ passes through here.
//   - known secrets (vault values, card forms/name/zip) -> {{vault}} / {{card}}
//   - identifying profile values -> {{profile.<key>}}
//   - the redactor (key-shaped strings, card numbers by Luhn)
//   - free-text PII: e-mails, phone-like numbers and 4+ digit runs (prices with a currency kept), street addresses,
//     "to <Name Name>" person phrases
// plus findSecret(), the fail-closed check the recorder and the exporter run on the final serialized record.
import fs from 'node:fs';
import { paths } from '../config.js';
import { createRedactor } from '../redact.js';
import { scrubPans } from '../pan.js';
import { profileEntries, type ProfileEntry } from '../learn/placeholders.js';
import type { Redactor } from '../types.js';

export const REDACTION_VERSION = 1;

export interface SecretSet {
  /** Values that must never appear (vault values, card long forms, card name/zip). Lower-cased, >= 4 chars. */
  secrets: { value: string; tag: string }[];
  /** Profile values (identifying ones also count as secrets for the fail-closed check). */
  profile: ProfileEntry[];
  /** True when the wallet could not be read (cards then rely on the PAN scan only). */
  walletUnavailable?: boolean;
}

/** Profile keys that identify a person (same idea as learn/placeholders IDENTIFYING, plus postal/place). */
const IDENTIFYING = /name|navn|mail|phone|mobile|tlf|telefon|address|adresse|street|gate|user|birth|fødsel|postal|postnummer|zip/;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const norm = (s: string) => s.normalize('NFKC').toLowerCase();

/** Vault values, wallet cards and profile.md of the current AUTOPILOT_HOME. Never throws. */
export async function loadSecretSet(): Promise<SecretSet> {
  const secrets: SecretSet['secrets'] = [];
  const add = (v: string | undefined, tag: string) => { const t = (v ?? '').trim(); if (t.length >= 4) secrets.push({ value: t, tag }); };
  try {
    const { vaultList, vaultGet } = await import('../vault.js');
    for (const e of vaultList()) add(vaultGet(e.site, e.field), 'vault');
  } catch { /* no vault */ }
  let walletUnavailable = false;
  try {
    const { loadCards, cardForms, cardScrubHints, walletVersion } = await import('../wallet.js');
    if (walletVersion() === 2) {
      // P2 K1: a PIN-bound wallet gives no numbers without the PIN (exported text is still PAN-pattern scrubbed); the
      // name on card and postal code are exact-scrubbed as before
      for (const v of await cardScrubHints()) add(v, 'card');
      walletUnavailable = true; // honest label: numbers are pattern-checked only (card_check: pattern_only)
    } else for (const c of await loadCards()) {
      for (const f of cardForms(c).long) add(f, 'card');
      add(c.name, 'card');
      add(c.zip, 'card');
    }
  } catch { walletUnavailable = true; }
  let profile: ProfileEntry[] = [];
  try { profile = profileEntries(fs.readFileSync(paths.profile, 'utf8')); } catch { /* none */ }
  return { secrets: dedupe(secrets), profile, ...(walletUnavailable ? { walletUnavailable } : {}) };
}

function dedupe(xs: SecretSet['secrets']): SecretSet['secrets'] {
  const seen = new Set<string>();
  return xs.filter((x) => { const k = norm(x.value); if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => b.value.length - a.value.length);
}

export interface Scrubber {
  /** Scrub one string (any length; callers cap AFTER scrubbing). */
  text(s: string): string;
  /** Scrub a URL: origin + path only, path segments with tokens/numbers/personal values replaced. */
  url(u: string | undefined): string | undefined;
  /** Map a literal the model typed to a placeholder (never returns the literal). */
  placeholder(literal: string, label?: string): string;
  readonly set: SecretSet;
}

const PRICE_AFTER = /^\s?(?:kr|nok|sek|dkk|eur|usd|gbp|€|\$|,-|\.-)/i;

/** Free-text PII patterns. Exported for tests. */
export function scrubPii(s: string): string {
  let out = s;
  out = out.replace(/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu, '{{email}}');
  // phone-like: +47 912 34 567, 912 34 567, (555) 123-4567
  out = out.replace(/(?<![\w])\+?\(?\d{2,4}\)?(?:[\s.-]\d{2,4}){2,4}(?![\w])/g, (m, off: number, all: string) => (PRICE_AFTER.test(all.slice(off + m.length)) ? m : '{{number}}'));
  // 4+ digit runs (order numbers, codes, postcodes, account numbers), but keep prices ("1500 kr") and years in dates
  out = out.replace(/(?<!\d)\d{4,}(?!\d)/g, (m, off: number, all: string) => {
    if (PRICE_AFTER.test(all.slice(off + m.length))) return m;
    if (/^(19|20)\d\d$/.test(m) && /\b(19|20)\d\d[-/.]\d/.test(all.slice(off, off + 8))) return m;
    return '{{number}}';
  });
  // 3+3 digit codes and account fragments ("123 456", "482-913")
  out = out.replace(/(?<![\d{])\d{3}[\s-]\d{3}(?!\d)/g, (m, off: number, all: string) => (PRICE_AFTER.test(all.slice(off + m.length)) ? m : '{{number}}'));
  // street addresses: "Storgata 5", "Thorvald Meyers gate 14", "12 Main Street"
  out = out.replace(/\b(?:[\p{Lu}][\p{L}.-]+\s){0,3}[\p{L}-]*(?:gate|gata|veien|vei|vegen|veg|gaten|allé|alle|plass|stien|[Ss]treet|[Ss]t\.|[Rr]oad|[Rr]d\.|[Aa]venue|[Aa]ve\.|[Ll]ane|[Dd]rive|straße|strasse|gatan|vägen)\s+\d+\s?[a-zA-Z]?\b/gu, '{{address}}');
  out = out.replace(/\b\d+\s+(?:[\p{Lu}][\p{L}-]+\s){1,3}(?:street|st|road|rd|avenue|ave|lane|drive|blvd)\b\.?/gu, '{{address}}');
  // person phrases: "to Kari Hansen", "til Ola Nordmann", "recipient: Kari Hansen"
  out = out.replace(/\b(to|til|for|recipient:?|mottaker:?|name:?|navn:?|dear|kjære)\s+[\p{Lu}][\p{Ll}'-]+(?:\s+[\p{Lu}][\p{Ll}'-]+){1,2}\b/gu, (m, w: string) => `${w} {{person}}`);
  return out;
}

export function createScrubber(set: SecretSet, redactor: Redactor = createRedactor()): Scrubber {
  // identifying profile values, longest first; derived parts too (first/last name, address parts)
  const prof = set.profile
    .filter((e) => e.value.length >= 3 && (IDENTIFYING.test(e.path) || /\d/.test(e.value) || e.value.includes(' ')))
    .sort((a, b) => b.value.length - a.value.length);
  const profRes = prof.map((e) => ({ re: new RegExp(`(?<![\\p{L}\\p{N}])${esc(e.value)}(?![\\p{L}\\p{N}])`, 'giu'), ph: `{{profile.${e.path}}}` }));
  const secRes = set.secrets.map((x) => ({ re: new RegExp(esc(x.value), 'gi'), ph: `{{${x.tag}}}` }));

  function text(s: string): string {
    if (typeof s !== 'string' || !s) return s;
    let out = s.normalize('NFKC');
    for (const r of secRes) out = out.replace(r.re, r.ph);
    for (const r of profRes) out = out.replace(r.re, r.ph);
    out = redactor.redact(out);
    out = scrubPans(out);
    out = scrubPii(out);
    return out;
  }

  function url(u: string | undefined): string | undefined {
    if (!u) return undefined;
    let x: URL;
    try { x = new URL(u); } catch { return text(u.replace(/[?#].*$/, '')).slice(0, 200); }
    if (!/^https?:$/.test(x.protocol)) return `${x.protocol}`;
    const segs = x.pathname.split('/').map((seg) => {
      if (!seg) return seg;
      let d = seg;
      try { d = decodeURIComponent(seg); } catch { /* keep */ }
      if (/@/.test(d)) return ':email';
      if (/\d{4,}/.test(d)) return ':n';
      if (d.length >= 16 && /\d/.test(d) && /[a-z]/i.test(d)) return ':token';
      if (d.length >= 32) return ':token';
      const t = text(d);
      return t === d ? seg : t.replace(/[{}]/g, '').replace(/^profile\./, ':');
    });
    // fragments: only short route-like ones (#/cart); anything else may hold an e-mail, token or name
    const hash = !x.hash ? '' : /^#\/?[a-z0-9/_-]{0,30}$/i.test(x.hash) && !/\d{4,}/.test(x.hash) ? x.hash : '#…';
    const host = text(x.hostname) === x.hostname ? x.host : ':host';
    return `${x.protocol}//${host}${segs.join('/')}${x.search ? '?…' : ''}${hash}`.slice(0, 200);
  }

  function placeholder(literal: string, label?: string): string {
    const v = norm(literal.trim());
    if (!v) return '{{empty}}';
    for (const x of set.secrets) if (norm(x.value) === v) return `{{${x.tag}}}`;
    for (const e of set.profile) if (norm(e.value) === v) return `{{profile.${e.path}}}`;
    void label;
    return '{{literal}}';
  }

  return { text, url, placeholder, set };
}

/**
 * The fail-closed check: the first known secret (or identifying profile value of 4+ chars, or a card number by Luhn)
 * found in `serialized`, as a tag (never the value), or null.
 */
export function findSecret(serialized: string, set: SecretSet): string | null {
  const hay = norm(serialized);
  for (const x of set.secrets) {
    const v = norm(x.value);
    // all-digit values (zip, short codes) only count as whole numbers, not inside timestamps or hashes
    if (/^[\d\s-]+$/.test(v) ? new RegExp(`(?<!\\d)${esc(v)}(?!\\d)`).test(hay) : hay.includes(v)) return x.tag;
  }
  for (const e of set.profile) {
    if (!IDENTIFYING.test(e.path) || e.value.length < 4) continue;
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${esc(norm(e.value))}(?![\\p{L}\\p{N}])`, 'u');
    if (re.test(hay)) return `profile.${e.path}`;
  }
  if (scrubPans(serialized) !== serialized) return 'card-number';
  return null;
}
