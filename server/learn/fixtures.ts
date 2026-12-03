// P2 I3: made-up test values -> {{fixture:<name>}}. Only on local test hosts, only in the
// daemon's learning paths. The value goes to the origin's fixture file (fixture-store.ts), never into a flow, a draft, a
// note, a label or a log line. Real profile, vault, inbox, card and TOTP values, passwords and anything that looks like
// an id are never fixtures: the step then stops the segment as before.
import { vaultGet, vaultList } from '../vault.js';
import { containsPersonal, normalize, type ProfileEntry } from './placeholders.js';
import { commitFixtures, localOrigin, pendingFixtures, readFixtures, readPending, savePending, dropPending } from './fixture-store.js';

/** Collects the values one compile turns into fixtures (names are claimed against the committed and pending files). */
export interface FixtureSink {
  origin: string;
  taskId: string;
  /** Names committed on this origin, with their values. */
  committed: Record<string, string>;
  /** Names other runs claimed and have not committed yet. */
  pending: Record<string, string>;
  /** What this compile added. */
  added: Record<string, string>;
}

/** A sink for a run whose start page is on a local test host; undefined anywhere else (no fixtures there). */
export function fixtureSink(startUrl: string | undefined, taskId: string): FixtureSink | undefined {
  const origin = localOrigin(startUrl);
  if (!origin) return undefined;
  return { origin, taskId, committed: readFixtures(origin), pending: pendingFixtures(origin), added: {} };
}

// Field labels whose values are never test fixtures: secrets, card data, one-time codes, identity numbers, phones.
const DENY_LABEL = /pass(word|ord|phrase)?|\bpin\b|cvc|cvv|cvn|security.?code|sikkerhetskode|card|kort|expir|utl[øo]p|gyldig til|valid thru|one.?time|\botp\b|2fa|two.?factor|verification|verify|engangs|sms|totp|auth(entication)?.?code|access.?code|token|api.?key|secret|hemmelig|birth|f[øo]dsel|personnummer|f[øo]dselsnummer|ssn|social security|national|phone|telefon|mobil|\btlf\b|iban|swift|bic|account.?number|kontonummer|routing/i;
const POSTAL_LABEL = /postal|post.?code|zip|postnummer|postnr/i;
const EMAIL = /^[\w.+-]+@([\w-]+(?:\.[\w-]+)+)$/;
// e-mail domains that cannot be a real person's address (RFC 2606/6761) or this machine
const RESERVED_MAIL = /(^|\.)(example\.(com|org|net)|example|test|invalid|localhost)$/i;
const INBOX_MAIL = /(^|\.)(mail\.localhost|mail\.tm|dcpa\.net|punkproof\.com)$/i;
const SIGNUP_PAGE = /sign-?up|register|registrer|create-?account|opprett|new-?account|ny-?bruker/i;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

export interface FieldInfo {
  label: string;
  role: string;
  /** Number of frames in the locator chain (1 = top page). */
  frames: number;
  /** The page the value was typed on. */
  url?: string;
}

export interface SafetyCtx {
  profile: ProfileEntry[];
  domain: string;
  redact: (s: string) => string;
}

/** Why `value` may not be a fixture, or null. Codes only (never the value) in what it returns. */
export function fixtureProblem(value: string, f: FieldInfo, ctx: SafetyCtx): string | null {
  const v = value.trim();
  // P2 I3: an empty value (a test clearing a field) and long test strings (up to 500) are fine; braces and line breaks are not
  if (value.length > 500 || /[{}\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) return 'fixture_shape';
  if (!v) return f.frames > 1 ? 'fixture_in_frame' : DENY_LABEL.test(f.label) ? 'fixture_field_denied' : null;
  if (!f.label.trim()) return 'fixture_no_label'; // P2 I3: a field we cannot name cannot be judged safe
  if (f.frames > 1) return 'fixture_in_frame'; // payment and other embedded forms: never
  if (DENY_LABEL.test(f.label)) return 'fixture_field_denied';
  if (f.url && SIGNUP_PAGE.test(f.url)) return 'fixture_signup_page'; // sign-up values must be unique per run: replay would clash
  if (ctx.redact(v) !== v) return 'fixture_secret'; // a vault secret, a captured secret, a current TOTP code
  const n = normalize(v);
  if (ctx.profile.some((e) => normalize(e.value) === n)) return 'fixture_profile_value';
  if (containsPersonal(v, ctx)) return 'fixture_personal';
  // every vault username or e-mail, on any site
  for (const site of new Set(vaultList().map((e) => e.site))) {
    for (const field of ['username', 'email']) {
      const u = vaultGet(site, field);
      if (u && normalize(u) === n) return 'fixture_vault_value';
    }
  }
  const mail = EMAIL.exec(v);
  if (mail) {
    if (INBOX_MAIL.test(mail[1])) return 'fixture_inbox_address';
    if (!RESERVED_MAIL.test(mail[1])) return 'fixture_real_mail_domain';
  } else if (/@/.test(v)) return 'fixture_shape';
  const digits = v.replace(/[\s-]/g, '');
  if (/^\d{13,19}$/.test(digits) && luhn(digits)) return 'fixture_card_number';
  const postal5 = POSTAL_LABEL.test(f.label) && /^\d{5}$/.test(v); // P2 M3: the rule below meant to allow a 5-digit postal code (a test of "exactly 4 digits"), but this line stopped it first
  if (!postal5 && /\d{5,}/.test(v.replace(/[\s-]/g, ''))) return 'fixture_long_number'; // order, card, phone, account numbers
  if (/\d{4}/.test(v) && !(POSTAL_LABEL.test(f.label) && /^\d{4,5}$/.test(v))) return 'fixture_long_number';
  if (/^\d{1,2}\s*\/\s*\d{2,4}$/.test(v)) return 'fixture_expiry';
  if (/[A-Za-z0-9_-]{24,}/.test(v)) return 'fixture_token';
  return null;
}

const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || 'value';

/** The fixture name for a value in a field (reusing a name that already holds the same value under that label). */
export function claimName(sink: FixtureSink, label: string, value: string): string {
  const base = slug(label);
  const all = { ...sink.pending, ...sink.committed, ...sink.added };
  for (let i = 1; i < 100; i++) {
    const name = i === 1 ? base : `${base}_${i}`;
    if (!(name in all)) { sink.added[name] = value; return name; }
    // the same value under that label: reuse (a name only another run's pending file holds is committed with ours too)
    if (all[name] === value) { if (!(name in sink.committed)) sink.added[name] = value; return name; }
  }
  return '';
}

/** A fixture placeholder for `value`, or why not. */
export function fixtureFor(sink: FixtureSink, value: string, f: FieldInfo, ctx: SafetyCtx): { ok: true; placeholder: string } | { ok: false; code: string } {
  const p = fixtureProblem(value, f, ctx);
  if (p) return { ok: false, code: p };
  const name = claimName(sink, f.label, value.trim() ? value.trim() : '');
  return name ? { ok: true, placeholder: `{{fixture:${name}}}` } : { ok: false, code: 'fixture_names_full' };
}

/** Does page text (a locator or check name) repeat a test value of 3+ characters? Then it must not be stored. */
export function echoesFixture(sink: FixtureSink | undefined, s: string): boolean {
  if (!sink) return false;
  const n = normalize(s);
  return Object.entries({ ...sink.pending, ...sink.committed, ...sink.added }).some(([k, v]) => v.trim().length >= 3 && !harmlessEcho(k, v) && n.includes(normalize(v)));
}
/** P2 M3: a few letters typed into a search field ("mug") name no one: the product links that contain them may be locators. */
export const harmlessEcho = (name: string, value: string) => /^(search|sok|query|filter)(_|$)/.test(name) && /^[\p{L} ]{3,30}$/u.test(value.trim());

/** Keep a compile's values until its run passed (exploring runs). */
export function holdFixtures(sink: FixtureSink | undefined) {
  if (sink && Object.keys(sink.added).length) savePending({ taskId: sink.taskId, origin: sink.origin, values: sink.added, at: new Date().toISOString() });
}

/** Commit a compile's values now (a flow saved right away: by-hand runs, relearn, repair). False on a name clash. */
export function commitSink(sink: FixtureSink | undefined): boolean {
  if (!sink || !Object.keys(sink.added).length) return true;
  return commitFixtures(sink.origin, sink.added).conflicts.length === 0;
}

/** A passing run: its held values become the origin's fixtures. False when a name now means another value. */
export function commitPending(taskId: string): boolean {
  const p = readPending(taskId);
  if (!p) return true;
  const r = commitFixtures(p.origin, p.values);
  dropPending(taskId);
  return r.conflicts.length === 0;
}

export { dropPending };
