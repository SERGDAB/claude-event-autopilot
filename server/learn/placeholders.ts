// P2 B2: literal values <-> placeholders. A flow never stores a literal value: the compiler maps what the model typed
// back to {{task.*}}, {{profile.*}}, {{inbox.address}} or {{vault:site/username}}, or rejects the flow. At replay,
// only the non-secret kinds (task, profile, inbox) are resolved here; vault and card placeholders go to BrowserGuard.
import fs from 'node:fs';
import { paths } from '../config.js';
import { vaultList, vaultGet } from '../vault.js';
import { localOrigin, readFixtures } from './fixture-store.js'; // P2 I3

export const normalize = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

const slugKey = (k: string) => k.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);

// ---------- profile ----------

export type ProfileEntry = { path: string; value: string };

/** profile.md "- Key: value" lines -> entries incl. derived parts (comma parts, postal code/place, first/last name). */
export function profileEntries(text: string | undefined): ProfileEntry[] {
  if (!text) return [];
  const out: ProfileEntry[] = [];
  const seen = new Set<string>();
  const add = (p: string, v: string) => {
    const val = v.trim();
    if (!val || seen.has(p)) return;
    seen.add(p);
    out.push({ path: p, value: val });
  };
  const whole: ProfileEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*[-*]\s*([^:]{1,60}):\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = slugKey(m[1]);
    const value = m[2].trim();
    if (!key || !value || value.startsWith('(')) continue;
    whole.push({ path: key, value });
  }
  for (const e of whole) add(e.path, e.value); // whole values first: they win over derived parts
  for (const e of whole) {
    if (/name/.test(e.path) && !/,/.test(e.value)) {
      const words = e.value.split(/\s+/);
      if (words.length >= 2) { add(`${e.path}.first`, words[0]); add(`${e.path}.last`, words.slice(1).join(' ')); }
    }
    const parts = e.value.split(/\s*,\s*/).filter(Boolean);
    if (parts.length >= 2) {
      parts.forEach((p, i) => {
        add(`${e.path}.${i + 1}`, p);
        const pc = /^(\d{3,6})\s+(.+)$/.exec(p);
        if (pc) { add(`${e.path}.${i + 1}.postal`, pc[1]); add(`${e.path}.${i + 1}.place`, pc[2]); }
      });
    }
  }
  return out;
}

export function readProfileEntries(): ProfileEntry[] {
  try { return profileEntries(fs.readFileSync(paths.profile, 'utf8')); } catch { return []; }
}

// ---------- task params from the goal ----------

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  en: 1, ett: 1, ei: 1, to: 2, tre: 3, fire: 4, fem: 5,
};
const LEADING_VERBS = /^(buy|add|order|get|find|purchase|book|kjøp|bestill|legg|finn|open|go|visit)\s+/i;
const CONNECTORS = new Set(['of', 'and', '&', 'the', 'de', 'med', 'og', 'for', 'ex', 'x']);

/**
 * Values a goal names: the item (quoted text or a Title Case phrase of 2+ words), its quantity (a number or number word
 * right before the item), an e-mail address. Explicit task params win. Values are what the user wrote, nothing secret.
 */
export function goalParams(goal: string, explicit?: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const text = goal.replace(/https?:\/\/\S+/g, ' ').replace(/\b[\w.-]+\.(localhost|com|no|se|dk|org|net|io)(:\d+)?\S*/gi, ' ');
  const email = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.exec(goal);
  if (email) out.email = email[0];
  const quoted = [...text.matchAll(/["“”«»]([^"“”«»]{2,80})["“”«»]/g)].map((m) => m[1].trim());
  let item: string | undefined = quoted[0];
  if (!item) {
    const words = text.split(/\s+/).map((w) => w.replace(/^[^\p{L}\p{N}&]+|[^\p{L}\p{N}]+$/gu, ''));
    const raw = text.split(/\s+/);
    let best: string[] = [];
    let cur: string[] = [];
    const flush = () => {
      while (cur.length && CONNECTORS.has(cur[cur.length - 1].toLowerCase())) cur.pop();
      if (cur.length >= 2 && cur.join(' ').length > best.join(' ').length) best = cur;
      cur = [];
    };
    const isCap = (w: string) => /^[\p{Lu}][\p{L}\p{N}'’-]*$/u.test(w);
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      // a number joins only right after a capitalised word ("Mega Evolution 6"), never after a connector or a verb
      const num = cur.length > 0 && isCap(cur[cur.length - 1]) && !LEADING_VERBS.test(`${cur.join(' ')} `) && /^\d+[\p{L}]*$/u.test(w);
      if (isCap(w) || num) cur.push(w);
      else if (cur.length && CONNECTORS.has(w.toLowerCase())) cur.push(w);
      else flush();
      if (/[.,;:!?]$/.test(raw[i] ?? '')) flush(); // a sentence/clause end closes the phrase
    }
    flush();
    if (best.length) item = best.join(' ').replace(LEADING_VERBS, '');
    // a phrase needs two capitalised words (not counting connectors and numbers): "Oslo for 2" is not an item
    if (item && item.split(/\s+/).filter(isCap).length < 2) item = undefined;
  }
  if (item) {
    out.item = item;
    const before = text.slice(0, text.indexOf(item)).trim().split(/\s+/).pop()?.toLowerCase() ?? '';
    const n = /^\d{1,3}$/.test(before) ? Number(before) : NUMBER_WORDS[before];
    if (n) out.qty = String(n);
  }
  // P2 H2: every quoted text and every upper-case code with a digit ("FJORD10") the goal names is a task param too, so a
  // value typed from the goal maps to {{task.quoted_2}} / {{task.code_1}}; derived the same way from the same goal at replay
  quoted.slice(0, 12).forEach((q, i) => { if (!/[{}\r\n]/.test(q)) out[`quoted_${i + 1}`] = q; });
  const codes = [...text.matchAll(/(?<![\p{L}\p{N}])([A-Z][A-Z0-9]{2,19})(?![\p{L}\p{N}])/gu)].map((m) => m[1]).filter((c) => /\d/.test(c));
  [...new Set(codes)].slice(0, 8).forEach((c, i) => { out[`code_${i + 1}`] = c; });
  for (const [k, v] of Object.entries(explicit ?? {})) {
    if ((typeof v === 'string' || typeof v === 'number') && /^[a-z][a-z0-9_]{0,30}$/i.test(k)) out[k] = String(v);
  }
  return out;
}

/** P2 H2: params of an exploring run (suite flow, verify-explore): no single item or quantity (the goal names a test,
 * not a product); quoted texts, codes and an e-mail stay. */
export function exploreParams(goal: string, explicit?: Record<string, unknown>): Record<string, string> {
  const { item: _i, qty: _q, ...rest } = goalParams(goal);
  void _i; void _q;
  for (const [k, v] of Object.entries(explicit ?? {})) {
    if ((typeof v === 'string' || typeof v === 'number') && /^[a-z][a-z0-9_]{0,30}$/i.test(k)) rest[k] = String(v);
  }
  return rest;
}

// ---------- intent ----------

/** Short normalized intent: task.intent if given, else inferred from the goal's verbs. */
export function inferIntent(goal: string, given?: string): string {
  // D1: hands tasks carry intent 'hands' (a mode marker, not what the task does): infer from the goal instead
  if (given && given.trim() && given.trim().toLowerCase() !== 'hands') return given.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'task';
  const g = goal.toLowerCase();
  if (/\b(sign ?up|register|create (an |a )?account|registrer)\b/.test(g)) return 'signup';
  if (/\b(log ?in|sign ?in|logg inn)\b/.test(g)) return 'login';
  if (/\b(buy|purchase|order|checkout|check out|cart|basket|kjøp|bestill|handlekurv)\b/.test(g)) return 'buy';
  if (/\b(unsubscribe|cancel|avslutt)\b/.test(g)) return 'cancel';
  if (/\b(find|search|compare|price|look up|finn|søk)\b/.test(g)) return 'find';
  if (/\b(book|reserve|bestill time)\b/.test(g)) return 'book';
  return 'task';
}

// ---------- mapping a literal ----------

export interface MapContext {
  /** Flow domain (vault/inbox lookups). */
  domain: string;
  params: Record<string, string>;
  profile: ProfileEntry[];
}

/** Inbox providers' address domains (server/mailbox.ts uses mail.localhost locally, mail.tm otherwise). */
const INBOX_DOMAIN = /@(mail\.localhost|[\w-]+\.(mail\.tm)|mail\.tm|[\w-]+\.(?:dcpa\.net|punkproof\.com))$/i;

/** The vault username stored for the site (or a parent domain), if any. Not a secret. */
export function vaultUsername(domain: string): { site: string; value: string } | undefined {
  const sites = [...new Set(vaultList().map((e) => e.site))].filter((s) => domain === s || domain.endsWith('.' + s));
  for (const s of sites) {
    const v = vaultGet(s, 'username') ?? vaultGet(s, 'email');
    if (v) return { site: s, value: v };
  }
  return undefined;
}

// Words a form field's label uses for each profile key part (English + Norwegian).
const LABEL_WORDS: Record<string, string[]> = {
  name: ['name', 'navn'], first: ['first', 'fornavn', 'given'], last: ['last', 'etternavn', 'surname', 'family'],
  city: ['city', 'town', 'poststed', 'sted', 'by'], place: ['city', 'town', 'poststed', 'sted', 'by'],
  country: ['country', 'land'], postal: ['postal', 'zip', 'postcode', 'postnummer', 'postnr'],
  address: ['address', 'adresse', 'street', 'gate', 'vei'], phone: ['phone', 'mobile', 'telefon', 'mobil', 'tlf'],
  mobile: ['phone', 'mobile', 'telefon', 'mobil', 'tlf'], email: ['email', 'e-mail', 'e-post', 'epost', 'mail'],
};

/**
 * A short or derived profile value ("Oslo", "Norway", the first name, an address part) maps only when the field's
 * label says what it is; otherwise "Oslo" typed into a hotel search would become {{profile.city}}.
 */
function labelFits(e: ProfileEntry, label: string | undefined): boolean {
  const derived = e.path.includes('.');
  const short = !/[\s@\d]/.test(e.value);
  if (!derived && !short) return true;
  if (!label) return false;
  const l = normalize(label);
  const parts = e.path.split(/[._]/).filter((p) => !/^\d+$/.test(p));
  const key = parts[parts.length - 1];
  const words = LABEL_WORDS[key] ?? (parts.flatMap((p) => LABEL_WORDS[p] ?? [p]));
  return words.some((w) => new RegExp(`(^|[^\\p{L}])${w.replace(/[-]/g, '\\-')}`, 'u').test(l));
}

/** Map one literal value to a placeholder, or null if it can't be mapped (the flow is then rejected). */
export function mapLiteral(value: string, ctx: MapContext, fieldLabel?: string): string | null {
  const v = normalize(value);
  if (!v) return null;
  for (const [k, p] of Object.entries(ctx.params)) if (normalize(p) === v) return `{{task.${k}}}`;
  for (const e of ctx.profile) if (normalize(e.value) === v && labelFits(e, fieldLabel)) return `{{profile.${e.path}}}`;
  const u = vaultUsername(ctx.domain);
  if (u && normalize(u.value) === v) return INBOX_DOMAIN.test(u.value) ? '{{inbox.address}}' : `{{vault:${u.site}/username}}`;
  return null;
}

/** Profile keys that identify a person (country, city, language, budget do not on their own). */
const IDENTIFYING = /name|mail|phone|mobile|tlf|address|adresse|street|user|birth|fødsel/;

/** True if `s` contains (as whole words) an identifying profile value of 4+ chars or the site's vault username. */
export function containsPersonal(s: string, ctx: Pick<MapContext, 'domain' | 'profile'>): boolean {
  const n = normalize(s);
  if (!n) return false;
  const has = (pv: string) => pv.length >= 4 && new RegExp(`(^|[^\\p{L}\\p{N}])${pv.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u').test(n);
  for (const e of ctx.profile) {
    if (!IDENTIFYING.test(e.path) || /\.(postal|place)$/.test(e.path)) continue;
    if (has(normalize(e.value))) return true;
  }
  const u = vaultUsername(ctx.domain);
  if (u && has(normalize(u.value))) return true;
  return false;
}

/** E-mail addresses, long digit runs (order/card/phone numbers), or something that looks like a token. */
export function looksSensitive(s: string): boolean {
  return /[\w.+-]+@[\w-]+\.[\w.-]+/.test(s) // e-mail
    || /\d{4,}/.test(s) || /\d{2,}[\s-]\d{2,}[\s-]\d{2,}/.test(s) // order, card, phone numbers
    || /[A-Za-z0-9_-]{24,}/.test(s); // tokens
}

const PRICE = /\s*[·•|–-]?\s*\d[\d\s.,]*\s?(?:kr|nok|sek|dkk|eur|usd|€|\$|,-)(?![\p{L}])/giu;
/**
 * A locator name without the parts that change between runs: prices ("Place order · 238 kr" -> "Place order") and a
 * trailing count ("Cart 1" -> "Cart"). `changed` says whether it must be matched as a substring.
 */
export function stableName(name: string): { name: string; changed: boolean } {
  const out = name.replace(PRICE, '').replace(/\s*\(?\d{1,3}\)?\s*$/, '').replace(/\s*[·•|–-]\s*$/, '').trim();
  return { name: out, changed: out !== name.trim() };
}

// ---------- resolving at replay ----------

const PH = /\{\{\s*(task|profile|inbox|fixture)[.:]([^}\s]+)\s*\}\}/g; // P2 I3: fixture

/**
 * Resolve task/profile/inbox placeholders in `s` (vault/card placeholders are left for the guard).
 * Throws with a short reason (no values) when one can't be resolved or a resolved value smuggles a placeholder.
 */
export function resolveNonSecret(s: string, ctx: { params: Record<string, string>; profile: ProfileEntry[]; domain: string; /** P2 I3: the flow's start origin (fixtures) */ origin?: string }): string {
  let fx: Record<string, string> | undefined; // P2 I3: read once per call
  return s.replace(PH, (_m, kind: string, key: string) => {
    let v: string | undefined;
    if (kind === 'fixture') { // P2 I3: suite fixtures resolve only for a flow that starts on a local test host
      const o = localOrigin(ctx.origin);
      if (!o) throw new Error(`{{fixture.${key}}} resolves only on a local test site`);
      v = (fx ??= readFixtures(o))[key];
    } else
    if (kind === 'task') v = ctx.params[key];
    else if (kind === 'profile') v = ctx.profile.find((e) => e.path === key)?.value;
    else if (kind === 'inbox' && (key === 'address' || key === 'email')) v = vaultUsername(ctx.domain)?.value;
    if (v === undefined || (v === '' && kind !== 'fixture')) throw new Error(`missing value for {{${kind}.${key}}}`); // P2 I3: a fixture may be empty (a cleared field)
    if (/[{}]/.test(v)) throw new Error(`value for {{${kind}.${key}}} contains braces`);
    return v;
  });
}

/** Placeholder names a string uses, e.g. ['task.item']. */
export function placeholdersIn(s: string): string[] {
  return [...s.matchAll(/\{\{\s*(profile|vault|card|task|inbox|fixture)[.:]([^}\s]+)\s*\}\}/g)].map((m) => `${m[1]}.${m[2]}`); // P2 I3: fixture
}
