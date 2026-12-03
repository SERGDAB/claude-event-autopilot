// P2 E2: "make it more autonomous". Pure decisions used by the
// task manager, the operator, the gate and the CLI, kept here so each one is unit-tested (server/autonomy.test.ts):
// usage-limit / transient-error stops and whether a task may re-run by itself, the default site scope of a test the
// user started, the timeout floor, the dry-run identity rule and personal-data check, reversible clicks in Strict mode,
// playbook_save and test_image.
import fs from 'node:fs';
import path from 'node:path';
import type { Redactor, Task, TaskSpec } from './types.js';
import { paths, domainOf } from './config.js';
import { siteMatches, taskShops } from './purchase.js';
import { writeTestCard } from './suites/image.js';

type Input = Record<string, unknown>;

// ---------- A1 / A9: why did the operator's SDK session stop? ----------

export type SdkStop = { kind: 'limit' | 'transient'; retryAt: number; reason: string; resetText?: string };

/** Longest wait for a usage limit; a later reset (weekly limit) fails the task with the reset time instead. */
export const MAX_LIMIT_WAIT_MS = 12 * 3600_000;
const MARGIN_MS = 60_000;
const UNKNOWN_RESET_MS = 30 * 60_000;
const TRANSIENT_RETRY_MS = 15_000;

const LIMIT_RE = /\b(hit|reached) your [\w\s-]{0,40}limit\b|usage limit reached|\b(?:\d+-hour|5-hour|weekly|daily|session|opus|sonnet) limit reached\b|out of (?:usage )?credits|limit reached\|\d{10}/i;
const RATE_RE = /rate_limit_error|API Error:\s*429\b|\b429 Too Many Requests\b/i;
const TRANSIENT_RE = /\b(ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EPIPE)\b|socket hang up|fetch failed|network (?:error|connection lost)|overloaded_error|\bOverloaded\b|API Error:\s*5\d\d\b|Internal server error|ede_diagnostic/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Offset (ms) of `tz` from UTC at the instant `utcMs`. */
function tzOffsetMs(utcMs: number, tz: string): number {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(new Date(utcMs))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) - Math.floor(utcMs / 1000) * 1000;
}
/** A wall-clock time in `tz` as epoch ms (DST-safe for ordinary times). */
function wallToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const guess = Date.UTC(y, mo, d, h, mi);
  const first = guess - tzOffsetMs(guess, tz);
  return guess - tzOffsetMs(first, tz);
}
function partsIn(utcMs: number, tz: string): { y: number; mo: number; d: number } {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(new Date(utcMs))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return { y: p.year, mo: p.month - 1, d: p.day };
}
function validTz(tz: string | undefined): string | undefined {
  if (!tz) return undefined;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return undefined; }
}

/** When does the limit in this message reset? epoch ms, or undefined when the text names no time. */
export function parseReset(text: string, now = Date.now(), defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone): number | undefined {
  const epoch = /\|(\d{10}|\d{13})\b/.exec(text);
  if (epoch) { const n = Number(epoch[1]); return epoch[1].length === 10 ? n * 1000 : n; }
  const after = /retry[- ]after[:\s]+(\d{1,6})\s*(ms|s|sec|seconds?|m|min|minutes?)?\b/i.exec(text);
  if (after) { const n = Number(after[1]); const u = (after[2] ?? 's').toLowerCase(); return now + (u === 'ms' ? n : u.startsWith('m') && u !== 'ms' ? n * 60_000 : n * 1000); }
  const m = /resets\s+(?:at\s+)?(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i.exec(text);
  if (!m) return undefined;
  const tz = validTz(m[6]?.trim()) ?? validTz(defaultTz) ?? 'UTC';
  let h = Number(m[3]);
  const mi = Number(m[4] ?? 0);
  const ap = m[5]?.toLowerCase();
  if (h > 23 || mi > 59) return undefined;
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  const today = partsIn(now, tz);
  if (m[1]) {
    const mo = MONTHS.indexOf(m[1].toLowerCase());
    let t = wallToUtc(today.y, mo, Number(m[2]), h, mi, tz);
    if (t < now - 86_400_000) t = wallToUtc(today.y + 1, mo, Number(m[2]), h, mi, tz);
    return t;
  }
  let t = wallToUtc(today.y, today.mo, today.d, h, mi, tz);
  // a reset that just passed (clock skew, a slow message) means "now", not tomorrow
  if (t < now - 10 * 60_000) t = wallToUtc(today.y, today.mo, today.d + 1, h, mi, tz);
  return t;
}

/**
 * Classify an SDK error result or session exception. Only ever called with SDK `result` messages that are errors and with
 * session-loop exceptions, never with assistant text or tool results (a page could print "you hit your limit").
 */
export function classifySdkStop(text: string | undefined, now = Date.now(), defaultTz?: string): SdkStop | null {
  if (!text) return null;
  const s = String(text).slice(0, 2000);
  const short = s.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (LIMIT_RE.test(s)) {
    const at = parseReset(s, now, defaultTz);
    const resetText = /resets?\s+[^·|\n]{1,60}/i.exec(s)?.[0]?.trim();
    return { kind: 'limit', retryAt: (at ?? now + UNKNOWN_RESET_MS) + MARGIN_MS, reason: short, ...(resetText ? { resetText } : {}) };
  }
  if (RATE_RE.test(s)) {
    const at = parseReset(s, now, defaultTz);
    return { kind: 'limit', retryAt: Math.max(at ?? 0, now + MARGIN_MS), reason: short };
  }
  if (TRANSIENT_RE.test(s)) return { kind: 'transient', retryAt: now + TRANSIENT_RETRY_MS, reason: short };
  return null;
}

/** "06:41" (today) or "Dec 3 06:41" in the daemon's local time. */
export function fmtWhen(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return new Date(now).toDateString() === d.toDateString() ? hm : `${d.toLocaleString('en-US', { month: 'short' })} ${d.getDate()} ${hm}`;
}

/** Fields E2 adds to a task (persisted by the task store; optional, so older readers ignore them). */
export type AutonomyFields = {
  /** First thing this task did that changed state (a submitted click, typing, a payment step, a new vault entry...). */
  stateChanged?: string;
  /** Times this task was re-run by itself (A1 limit resume, A9 transient retry). Never more than once. */
  autoRetries?: number;
  /** Waiting for a usage limit to reset (state 'queued'). */
  waitingLimit?: { resetAt: number; reason: string };
  /** It stopped at a usage limit and was not resumed (state 'failed'): when the limit resets. */
  limitHit?: { resetAt: number };
  purchaseRequested?: boolean;
};

export const isDryTask = (t: Pick<TaskSpec, 'dryRun' | 'kind'>) => t.dryRun === true || (t.kind === 'scenario' && t.dryRun !== false);

/** May this task be re-run by itself after `kind` stopped it? `why` says why not (shown to the user). */
export function autoRetryVerdict(t: TaskSpec & AutonomyFields & { state?: string }, kind: 'limit' | 'transient'): { ok: boolean; why?: string } {
  const no = (why: string) => ({ ok: false, why });
  if ((t.autoRetries ?? 0) >= 1) return no('it was already re-run once');
  if (t.state && ['done', 'failed', 'cancelled'].includes(t.state)) return no('the task already ended');
  if (t.purchaseRequested) return no('a purchase was requested during it');
  if (t.provision) return no('provisioning tasks are never re-run by themselves');
  if (t.intent === 'hands') return no('hands-mode tasks are driven by your Claude session');
  if (t.stateChanged) return no(`it already changed something (${t.stateChanged.slice(0, 80)})`);
  if (kind === 'limit' && !isDryTask(t) && t.source !== 'eval') return no('only read-only, dry-run, suite and eval tasks resume by themselves');
  return { ok: true };
}

/** Prompt line for a task that runs again after a stop. */
export function resumePromptLine(t: AutonomyFields & Partial<Pick<TaskSpec, 'dryRun' | 'kind'>>): string | undefined {
  if (!t.autoRetries) return undefined;
  return 'RESUMED: an earlier attempt of this task stopped (usage limit or a connection error) before it changed anything ' +
    'on a site. Start again from the beginning, but first check the current state: if the cart already holds items from the ' +
    'earlier attempt, empty it before adding anything; never repeat a step that created something.';
}

// ---------- A9: timeout floor ----------
export const MIN_TASK_TIMEOUT_MS = 60_000;
export function effectiveTimeoutMs(ms: number | undefined): { ms?: number; raised: boolean } {
  if (ms === undefined || !Number.isFinite(ms)) return { raised: false };
  return ms < MIN_TASK_TIMEOUT_MS ? { ms: MIN_TASK_TIMEOUT_MS, raised: true } : { ms, raised: false };
}

// ---------- A2: default site scope for a test the user started ----------

/** Hostname of a site argument ("https://x.no/a", "x.no:8088", "X.no"), or undefined. */
export function siteHost(site: string | undefined): string | undefined {
  if (!site) return undefined;
  const s = site.trim();
  const h = (domainOf(/^https?:\/\//i.test(s) ? s : `http://${s}`) ?? '').toLowerCase();
  return /^[a-z0-9.-]+$/.test(h) && h.includes('.') ? h : h === 'localhost' ? h : undefined;
}

/**
 * A scenario test the user started themselves (source 'user') with a --site and no explicit allowSites gets that site
 * as its scope (as if --allow-site), marked siteScopeDefault (deletes and scripts still ask). Agent sources never do.
 */
export function defaultSiteScope<T extends TaskSpec>(spec: T): T & Pick<TaskSpec, 'allowSites' | 'siteScopeDefault'> {
  if (spec.kind !== 'scenario' || spec.source !== 'user' || spec.allowSites !== undefined) return spec;
  const host = siteHost(spec.site);
  return host ? { ...spec, allowSites: [host], siteScopeDefault: true } : spec;
}

const AGENT_ENV = /^(CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CLAUDE_CODE_SSE_PORT|CLAUDE_AGENT_SDK_VERSION|CODEX_[A-Z_]+|CURSOR_AGENT|CURSOR_TRACE_ID|GEMINI_CLI|AIDER_[A-Z_]+|CLINE_[A-Z_]+|WINDSURF_[A-Z_]+|OPENCODE[A-Z_]*|AMP_[A-Z_]+|GOOSE_[A-Z_]+|CONTINUE_GLOBAL_DIR|AUTOPILOT_AGENT)$/;
/**
 * Was this CLI run typed by a person? A convenience default only (not proof: a person's terminal and an agent's can
 * look alike), used where it grants nothing an agent could not ask for itself (`--allow-site`).
 */
export function isUserRun(env: NodeJS.ProcessEnv, tty: boolean): boolean {
  if (!tty) return false;
  return !Object.keys(env).some((k) => AGENT_ENV.test(k) && env[k] !== undefined && env[k] !== '');
}

// ---------- A4 / A7: test identity and personal data in dry runs ----------

/** Clearly fake identity for forms on local test sites only. A constant: nothing on disk can change or promote it. */
export const TEST_IDENTITY = { name: 'Test Testesen', mobile: '+47 00000000', street: 'Testveien 1', postalCode: '0000', city: 'Testby' } as const;

export function isTestHost(domain: string | undefined): boolean {
  if (!domain) return false;
  const d = domain.toLowerCase().replace(/\.$/, '');
  return d === 'localhost' || d.endsWith('.localhost') || d === '127.0.0.1' || d === '[::1]' || d === '::1' || d.endsWith('.test');
}

/** Prompt line for dry runs: the fake identity on test hosts, "stop before personal fields" elsewhere. */
export function dryRunIdentityLine(t: Pick<Task, 'site' | 'goal' | 'kind' | 'dryRun' | 'source'>): string | undefined {
  if (!isDryTask(t)) return undefined;
  const shops = taskShops(t);
  const id = TEST_IDENTITY;
  const fake = `name "${id.name}", mobile "${id.mobile}", street "${id.street}", postal code "${id.postalCode}", city "${id.city}"`;
  if (shops.length && shops.every(isTestHost))
    return `Dry run on a local test site: there is no setup form. For name/phone/address fields use the clearly fake test identity (${fake}) and your own inbox for email; never real personal data.`;
  if (t.source === 'user' && t.kind !== 'scenario')
    return `Dry run started by the user: there is no setup form; never ask for name, mobile or card. Their profile data may be typed on the shop they named; if a field needs data the profile lacks, stop there and finish with cart and total. The fake test identity (${id.name}) is only for local test sites.`;
  return `Dry run: there is no setup form; never ask for name, mobile or card. On real shops do not type personal data (name, phone, email, street, postal code): stop at the first personal-data field and finish with "checkout reached, personal fields not filled" plus cart and total. The fake test identity (${id.name}) is only for local test sites.`;
}

/** Profile facts that count as personal data (empty/placeholder values skipped). */
export function profileFacts(text: string | undefined): { names: string[]; mobileDigits?: string; emails: string[]; streets: string[]; postal?: string } {
  const out = { names: [] as string[], emails: [] as string[], streets: [] as string[] } as ReturnType<typeof profileFacts>;
  if (!text) return out;
  const field = (label: string) => {
    const m = new RegExp(`^[ \\t]*-[ \\t]*(?:${label})[ \\t]*:[ \\t]*(.*)$`, 'im').exec(text);
    const v = (m?.[1] ?? '').trim();
    return !v || v.startsWith('(') ? '' : v;
  };
  const name = field('Name');
  for (const tok of name.split(/[\s,]+/)) if (tok.replace(/[^\p{L}]/gu, '').length >= 3) out.names.push(tok.toLowerCase());
  const digits = field('Mobile|Phone').replace(/\D/g, '');
  if (digits.length >= 8) out.mobileDigits = digits.slice(-8);
  for (const l of ['Email for receipts[^:\\n]*', 'Email for orders[^:\\n]*', 'Email']) {
    const e = /[^\s@]+@[^\s@]+\.[^\s@]+/.exec(field(l))?.[0];
    if (e) out.emails.push(e.toLowerCase());
  }
  const street = field('Street') || field('Shipping address|Address').split(',')[0]?.trim() || '';
  if (street.length >= 6) out.streets.push(street.toLowerCase());
  const pc = field('Postal code|Postcode|Zip') || /\b(\d{4,5})\b/.exec(field('Shipping address|Address'))?.[1] || '';
  if (/^[A-Za-z0-9 -]{3,10}$/.test(pc)) out.postal = pc.trim().toLowerCase();
  return out;
}

// Labels of personal-data fields. Not "email" (Autopilot's own inbox goes there) and not a bare "name" inside other words
// ("product name", "brukernavn"); a field labelled just "Name"/"Navn" counts.
const PERSONAL_LABEL = /\b((?:full|first|last|given|family|your|sur) ?name|fornavn|etternavn|fullt navn|phone|mobile|telefon|mobil|tlf|address|adresse|street|gateadresse|postnummer|postnr|post ?code|postal|zip)\b|^\W*(?:name|navn)\b(?!\s+(?:of|på|for|til)\b)/i;
const POSTAL_LABEL = /\b(postnummer|postnr|post ?code|postal(?: ?code)?|zip(?: ?code)?|postcode)\b/i;
const SEARCH_LABEL = /\b(search|søk|sok|finn|query)\b/i;
// "Email address" / "Website address" fields are not personal-data labels (Autopilot's own inbox goes there)
const NOT_PERSONAL_LABEL = /e-?mail|e-?post|web ?(?:site|side)?\s*address|\burl\b/i;
const ADDRESS_OR_POSTAL_LABEL = /\b(address|adresse|street|gate|postnummer|postnr|post ?code|postal|zip|postcode|poststed|city|by)\b/i;
const PLACEHOLDER_ONLY = /^\s*(\{\{\s*(vault|inbox)\s*:[^}]*\}\}\s*)+$/i;

/** (label, value) pairs of the typing in a browser tool call (Playwright type/fill_form, Chrome computer type/form_input, batches). */
export function typedFields(tool: string, input: Input): { label: string; value: string }[] {
  const out: { label: string; value: string }[] = [];
  if (Array.isArray(input.actions)) for (const a of input.actions as { name?: string; input?: Input }[]) out.push(...typedFields(String(a?.name ?? ''), a?.input ?? {}));
  const act = (typeof input.action === 'string' ? input.action : tool).toLowerCase();
  const label = ['element', 'action_summary', 'description', 'name', 'label'].map((k) => input[k]).filter((v) => typeof v === 'string').join(' ');
  if (Array.isArray(input.fields)) for (const f of input.fields as Input[]) {
    if (f && typeof f.value === 'string') out.push({ label: [f.name, f.label, f.element].filter((v) => typeof v === 'string').join(' '), value: f.value });
  }
  if (/type|fill|form_input|press_sequentially|select_option|key/.test(act)) {
    const keyAction = /key/.test(act) && !/type|fill|form_input|press_sequentially|select_option/.test(act);
    // key presses: key names ("Enter", "Tab", "ctrl+a") are not typing; a single character typed key by key is
    const isKeyName = (v: string) => /^[A-Z][a-zA-Z]+\d*$|\+|\s/.test(v) && [...v].length > 1;
    for (const k of ['text', 'value', 'key']) {
      const v = input[k];
      if (typeof v !== 'string') continue;
      if ((keyAction || k === 'key') && isKeyName(v)) continue;
      out.push({ label, value: v });
    }
    if (Array.isArray(input.values)) for (const x of input.values) if (typeof x === 'string') out.push({ label, value: x });
  }
  return out;
}

/**
 * Dry runs from agents/evals and every scenario test: on a host that is not a local test host, typing personal data
 * (the profile's name, mobile, email, street, postal code, or the fake test identity) or anything into a personal-data
 * field is refused. `find --postal` may type its postal code into a postal field on the shops it named. Returns the deny
 * message, or null.
 */
export function personalDataCheck(o: { task: Pick<Task, 'kind' | 'dryRun' | 'source' | 'params' | 'site' | 'goal'>; domain: string | undefined; tool: string; input: Input; profile: () => string | undefined }): string | null {
  const t = o.task;
  const applies = t.kind === 'scenario' || (isDryTask(t) && t.source !== 'user');
  if (!applies || isTestHost(o.domain)) return null;
  const fields = typedFields(o.tool, o.input).filter((f) => f.value.trim() && !PLACEHOLDER_ONLY.test(f.value));
  if (!fields.length) return null;
  const postal = (t.params as { postal?: { code?: unknown } } | undefined)?.postal;
  const postalCode = typeof postal?.code === 'string' ? postal.code.trim().toLowerCase() : undefined;
  const postalHere = !!postalCode && taskShops(t).some((s) => siteMatches(s, o.domain));
  const facts = profileFacts(o.profile());
  const id = TEST_IDENTITY;
  const where = o.domain ?? 'this site';
  const msg = (what: string) => `Dry run on ${where}: ${what} is personal data and is not typed on real sites in a dry run or test. ` +
    'Stop before the personal-data fields and finish with "checkout reached, personal fields not filled" (plus cart and total). ' +
    'The fake test identity is only for local test sites.';
  for (const f of fields) {
    const v = f.value.toLowerCase().replace(/\s+/g, ' ').trim();
    const words = new Set(v.split(/[^\p{L}\p{N}@.+-]+/u).filter(Boolean));
    const digits = v.replace(/\D/g, '');
    const isPostalTyping = !!postalCode && v === postalCode && postalHere && POSTAL_LABEL.test(f.label);
    if (isPostalTyping) continue;
    if (v.includes(id.name.toLowerCase()) || (digits.length >= 8 && digits.endsWith(id.mobile.replace(/\D/g, '').slice(-8))) || v.includes(id.street.toLowerCase()))
      return msg('the fake test identity');
    if (facts.names.some((n) => words.has(n))) return msg("the profile's name");
    if (facts.mobileDigits && digits.length >= 8 && digits.includes(facts.mobileDigits)) return msg("the profile's phone number");
    if (facts.emails.some((e) => v.includes(e))) return msg("the profile's email");
    if (facts.streets.some((s) => v.includes(s))) return msg("the profile's address");
    // the postal code alone is a short number: only in address/postal fields (a price "1500" is not a postal code)
    if (facts.postal && (words.has(facts.postal) || v === facts.postal) && (ADDRESS_OR_POSTAL_LABEL.test(f.label) || v !== facts.postal)) return msg(postalCode ? "the postal code outside a postal field of the shops this task named" : "the profile's postal code");
    if (PERSONAL_LABEL.test(f.label) && !SEARCH_LABEL.test(f.label) && !NOT_PERSONAL_LABEL.test(f.label)) return msg(`typing into "${f.label.slice(0, 60)}"`);
  }
  return null;
}

// ---------- A10: reversible clicks (Strict mode does not ask for them) ----------

const CART_WORDS = /cart|basket|handlekurv|handlevogn|kurv|bag\b/i;
const CART_REMOVE = /(remove|delete|slett|fjern|trash|minus|decrease|reduser)/i;
// Whole-label patterns (after trimming "Clicks", quotes and a trailing "button/link"), so "Skjul annonse" or
// "Like page 2" do not pass as navigation. Anything with a NOT_REVERSIBLE word is never reversible.
const NOT_REVERSIBLE = /log ?out|logg ut|sign ?out|log ?in|logg inn|sign ?in|sign ?up|register|registrer|continue|fortsett|proceed|check ?out|kassen?\b|\bsave\b|lagre|subscribe|abonner|accept|godta|agree|aksepter|\bsend\b|submit|confirm|bekreft|\bpay\b|betal|\border\b|bestill|\bbuy\b|kjøp|publish|publiser|upload|account|konto|follow|like\b|report|rapporter|membership|medlem/i;
const CART = String.raw`(?:the |my |your )?(?:shopping )?(?:cart|basket|bag|handlekurv(?:en)?|handlevogn(?:a|en)?|kurv(?:en)?)`;
const REVERSIBLE_LABELS = [
  new RegExp(String.raw`^(?:.{1,60}\s)?(?:add(?: \d{1,2})?|legg(?: \d{1,2})?) (?:to|i|til) ${CART}$`, 'iu'),                 // add to cart
  new RegExp(String.raw`^(?:remove|delete|slett|fjern|trash|decrease|reduser|minus)\b.{0,80}\b(?:from|fra|in|i) ${CART}$`, 'iu'), // remove from cart
  new RegExp(String.raw`^(?:(?:view|open|go to|show|vis|åpne|gå til) )?${CART}$`, 'iu'),                                    // open the cart
  /^(?:open|opens|åpne|åpner|toggle|toggles)\s+(?:the\s+)?(?:[\p{L}]+\s+)?(?:menu|meny|filters?|filtre|sort(?:ing)?(?:\s+options)?)$/iu,
  /^(?:filter|filtrer|sort by|sorter etter|sorter)\b.{0,40}$/iu,
  /^(?:(?:next|previous|neste|forrige) (?:page|side)|(?:page|side) \d{1,3}|show more|load more|vis flere|vis mer)$/iu,
];
const CLICK_ACTIONS = /^(left_click|click|browser_click)$/;

function isCartRemovalText(s: string): boolean {
  return CART_WORDS.test(s) && CART_REMOVE.test(s) && !/(order|bestill|kjøp|buy|pay|betal|account|konto)/i.test(s);
}

function clickLabel(s: string): string {
  return s.toLowerCase().replace(/[“”"'‘’«»]/g, '').replace(/\s+/g, ' ').trim()
    .replace(/^(?:clicks?|taps?|presses?)\s+(?:on\s+)?(?:the\s+)?/, '')
    .replace(/\s*\(\d+\)$/, '')
    .replace(/\s+(?:button|link|icon|tab|knapp|lenke|ikon)$/, '')
    .replace(/\s*\(\d+\)$/, '').trim();
}

/** A single click whose whole label says it is reversible: add to / remove from / open the cart, menus, filter/sort, pages. */
export function isReversibleClick(tool: string, input: Input): boolean {
  if (Array.isArray(input.actions)) {
    const acts = input.actions as { name?: string; input?: Input }[];
    return acts.length > 0 && acts.every((a) => {
      const n = String(a?.name ?? '').toLowerCase();
      const i = a?.input ?? {};
      const act = typeof i.action === 'string' ? i.action : '';
      const read = /screenshot|scroll|zoom|hover|wait|snapshot|read_page|get_page_text|find|navigate/.test(act || n) && !/click|type|fill|key|drag|upload|evaluate|javascript/.test(act || n);
      return read || isReversibleClick(n, i);
    });
  }
  const short = tool.replace(/^mcp__.+?__/, '').toLowerCase();
  const act = (typeof input.action === 'string' ? input.action : short).toLowerCase();
  if (!CLICK_ACTIONS.test(act)) return false;
  if (typeof input.text === 'string' || typeof input.value === 'string' || input.doubleClick || input.modifiers) return false;
  const raw = ['element', 'action_summary', 'description'].map((k) => input[k]).filter((v) => typeof v === 'string') as string[];
  if (!raw.length || NOT_REVERSIBLE.test(raw.join(' '))) return false;
  return raw.every((l) => { const c = clickLabel(l); return !!c && REVERSIBLE_LABELS.some((re) => re.test(c)); });
}

// ---------- A2: what the default scope never covers ----------
const DESTRUCTIVE = /(?<![\p{L}\p{N}_])(delete|deletes|deleted|remove|removes|erase|destroy|deactivate|slett|sletter|fjern|fjerner|avslutt|tøm|si opp)(?![\p{L}\p{N}_])|cancel (?:my |the |your )?(?:subscription|account|membership)|close (?:my |the |your )?account|avslutt konto/iu;
/** Words that make a step a delete (cart removals excluded): under the default site scope these still ask. */
export function isDestructive(s: string): boolean {
  return DESTRUCTIVE.test(s) && !isCartRemovalText(s);
}

// ---------- A6: playbook_save ----------
export const PLAYBOOK_MAX_BYTES = 64 * 1024;
/** A 13-19 digit run (spaces/dashes allowed) that passes the Luhn check. */
function cardLike(text: string): boolean {
  for (const m of text.matchAll(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g)) {
    const d = m[0].replace(/\D/g, '');
    let sum = 0;
    for (let i = 0; i < d.length; i++) { let n = Number(d[d.length - 1 - i]); if (i % 2) { n *= 2; if (n > 9) n -= 9; } sum += n; }
    if (sum % 10 === 0) return true;
  }
  return false;
}
const WIN_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

/** Write playbooks/<domain>.md atomically. `visited`: domains the task has been on (the playbook must be about one). */
export function savePlaybook(o: { domain: string; markdown: string; visited: string[]; redactor?: Redactor; dir?: string }): { ok: boolean; text: string; file?: string; isNew?: boolean } {
  const domain = String(o.domain ?? '').trim().toLowerCase().replace(/^www\./, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) || domain.includes('..') || WIN_DEVICE.test(domain))
    return { ok: false, text: 'domain must be a plain site domain such as "elkjop.no" (no path, no port).' };
  const visited = o.visited.map((d) => d.toLowerCase().replace(/^www\./, ''));
  if (!visited.some((v) => v === domain || v.endsWith('.' + domain)))
    return { ok: false, text: `Save playbooks only for sites this task visited (${visited.join(', ') || 'none yet'}).` };
  const md = String(o.markdown ?? '');
  if (!md.trim()) return { ok: false, text: 'markdown is empty.' };
  if (Buffer.byteLength(md, 'utf8') > PLAYBOOK_MAX_BYTES) return { ok: false, text: `The playbook is over ${PLAYBOOK_MAX_BYTES / 1024} KB; keep it short (what worked, quirks, selectors).` };
  if (/\{\{\s*card\s*:/i.test(md)) return { ok: false, text: 'Card placeholders never go into playbooks.' };
  if (cardLike(md.replace(/\{\{[^}]*\}\}/g, ''))) return { ok: false, text: 'The playbook contains a long number that looks like a card number; remove it.' };
  const clean = o.redactor ? o.redactor.redact(md) : md;
  const dir = o.dir ?? paths.playbooks;
  const file = path.join(dir, `${domain}.md`);
  if (path.dirname(file) !== path.resolve(dir)) return { ok: false, text: 'invalid domain.' };
  fs.mkdirSync(dir, { recursive: true });
  const isNew = !fs.existsSync(file);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, clean.endsWith('\n') ? clean : clean + '\n');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* none */ }
    return { ok: false, text: `Could not save the playbook: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}` };
  }
  return { ok: true, text: `Saved playbooks/${domain}.md${clean !== md ? ' (secret values were masked)' : ''}.`, file, isNew };
}

// ---------- A5: test_image ----------
export const TEST_IMAGES_PER_TASK = 10;
/** An original placeholder PNG (drawn in code) for upload steps in tests, in uploads/tasks/<taskId>/. */
export function makeTestImage(taskId: string, label?: string, dir = paths.uploads): { ok: boolean; text: string; file?: string } {
  if (!/^[\w-]{1,40}$/.test(taskId)) return { ok: false, text: 'invalid task id' };
  const d = path.join(dir, 'tasks', taskId);
  let n = 0;
  try { n = fs.readdirSync(d).filter((f) => /^test-image-\d+\.png$/.test(f)).length; } catch { /* none yet */ }
  if (n >= TEST_IMAGES_PER_TASK) return { ok: false, text: `Already made ${n} test images for this task; reuse one of them.` };
  const file = writeTestCard(d, `test-image-${n + 1}.png`, (label ?? 'TEST').slice(0, 8));
  return { ok: true, text: `Test image (original placeholder, 420x588 PNG): ${file}`, file };
}
