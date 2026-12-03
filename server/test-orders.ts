// P2 H1: test-orders mode. A suite/verify/bench run may press the final "Place order" button, but
// only on an origin the user granted with their approval PIN (`autopilot orders allow <origin>`, a local test host or a
// staging-like hosted test host), with published processor test card numbers or non-card test payment, never the
// wallet, never the purchase path and never the real-money spend ledger. Everything fails closed: leave the origin
// once and the task is a dry run for the rest of its life.
//
// Hook points (all delimited `P2 H1` in shared files):
//   gate.ts browserGate      -> testOrdersGate(): origin lock on every write, real page URL, code tools, card scan,
//                               {{testcard:...}} substitution, final-click page checks (async, has the browser page)
//   purchase.ts purchaseGate -> testOrderClick(): the final-click decision (never an approved purchase / ledger row)
//   purchase.ts requestPurchase -> refused in test-orders tasks
//   guard after check        -> page URLs in results (sticky downgrade)
//   browser context route    -> main-frame navigations to other origins are aborted while the task runs
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'; // P2 H4: HMAC grants, run unlocks
import { execFileSync } from 'node:child_process'; // P2 H4: DPAPI for the grant key
import type { BrowserContext, Page, Route } from 'playwright-core';
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { Bus, Task, TaskControl, TaskHooks } from './types.js';
import { BROWSER, paths } from './config.js';
import { verifyPin, pinMessage } from './approval-pin.js';
import { pinStamp, realChromeConsented } from './real-chrome.js';
import { luhnOk, PS_PROTECT, PS_UNPROTECT } from './wallet.js'; // P2 H4: + DPAPI scripts
import { psEnv } from './os-key.js'; // Q1
import { isReversibleClick, profileFacts, typedFields, TEST_IDENTITY } from './autonomy.js'; // P2 H4: + isReversibleClick
import { readProfile } from './setup.js';
import { vaultGet } from './vault.js';
import { isActingCall } from './page-truth.js'; // P2 M5 (WAVE-M B3)

type Input = Record<string, unknown>;

// ---------------------------------------------------------------- test values

/** Published processor test card numbers (Stripe, Adyen, Braintree, Checkout.com docs). No 3-D Secure cards: those
 * challenges are out of scope for test orders. Never chargeable in live mode. */
export const TEST_CARDS: Record<string, string> = {
  visa: '4242424242424242', visa_debit: '4000056655665556', mastercard: '5555555555554444', mastercard_2series: '2223003122003222',
  mastercard_debit: '5200828282828210', amex: '378282246310005', discover: '6011111111111117', diners: '3056930009020004',
  jcb: '3566002020360505', unionpay: '6200000000000005', visa_4111: '4111111111111111', visa_4012: '4012888888881881',
  checkout_visa: '4543474002249996', adyen_mastercard: '5555341244441115', adyen_amex: '370000000000002',
  decline: '4000000000000002', decline_insufficient: '4000000000009995', braintree_decline: '4000111111111115',
};
const TEST_NUMBERS = new Set(Object.values(TEST_CARDS));
export const isTestCardNumber = (digits: string) => TEST_NUMBERS.has(digits);

const TESTCARD = /\{\{\s*testcard:([a-z0-9_]+)(?:\/([a-z_]+))?\s*\}\}/gi;
const ANY_TESTCARD = /\{\{\s*testcard\s*:/i;
const ANY_CARD = /\{\{\s*card\s*:/i;
const testcardField = (brand: string, field: string | undefined): string | undefined => {
  const n = TEST_CARDS[brand.toLowerCase()];
  if (!n) return undefined;
  switch ((field ?? 'number').toLowerCase()) {
    case 'number': return n;
    case 'exp': return '12/34';
    case 'exp_month': return '12';
    case 'exp_year': return '2034';
    case 'cvc': return n.length === 15 ? '1234' : '123';
    case 'zip': return '12345';
    case 'name': return TEST_IDENTITY.name;
    default: return undefined;
  }
};

const CARD_SHAPE = /^[2-6]\d{12,18}$/; // Visa, Mastercard, Amex, Discover, Diners, JCB, UnionPay: 13-19 digits, 2-6 first
/**
 * Card numbers in typed text that are not published test numbers: digit runs (up to 3 separators of any kind between
 * digits), published test numbers cut out first, then every 13-19 digit window near the start of what is left (a field's
 * maxlength keeps a prefix; a stray digit in front must not hide a number) that has a card shape and passes Luhn.
 */
export function realCardNumbersIn(s: string): string[] {
  const out = new Set<string>();
  for (const m of s.matchAll(/\d(?:[^\p{L}\d]{0,3}\d){11,}/gu)) {
    let d = m[0].replace(/\D/g, '');
    for (const t of TEST_NUMBERS) d = d.split(t).join('|');
    for (const seg of d.split('|')) {
      for (let len = 13; len <= 19; len++) for (let i = 0; i + len <= seg.length && i < 8; i++) {
        const w = seg.slice(i, i + len);
        if (CARD_SHAPE.test(w) && luhnOk(w) && !isTestCardNumber(w)) out.add(w);
      }
    }
  }
  return [...out];
}
const isTestPrefix = (d: string) => [...TEST_NUMBERS].some((t) => t.startsWith(d));

// ---------------------------------------------------------------- hosts and origins

/** Hostname of an http(s) URL from the WHATWG parser (lower case, one trailing dot dropped), else undefined. */
export function hostOf(u: string): string | undefined {
  try {
    const x = new URL(u);
    if (x.protocol !== 'http:' && x.protocol !== 'https:') return undefined;
    return x.hostname.toLowerCase().replace(/\.$/, '');
  } catch { return undefined; }
}

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Exactly localhost, 127.0.0.1, [::1], *.localhost, *.test (contract H1). Never a substring match. */
export function isLocalTestHost(host: string | undefined): boolean {
  if (!host) return false;
  const h = host.toLowerCase().replace(/\.$/, '');
  if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1') return true;
  const labels = h.split('.');
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return false;
  const tld = labels[labels.length - 1];
  return tld === 'localhost' || tld === 'test';
}

const TEST_WORD = /^(staging|dev|test|qa|sandbox|preview)\d{0,3}$/;
const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'edu']);
/** A hosted test host: a label staging/dev/test/qa/sandbox/preview (optional digits) outside the registrable domain. */
export function hostedLabelOk(host: string | undefined): boolean {
  if (!host) return false;
  const h = host.toLowerCase().replace(/\.$/, '');
  if (/^[\d.]+$/.test(h) || h.includes(':') || h.startsWith('[')) return false; // IP literals never
  const labels = h.split('.');
  if (labels.length < 3 || !labels.every((l) => LABEL.test(l))) return false;
  const tld = labels[labels.length - 1];
  const reg = tld.length === 2 && SECOND_LEVEL.has(labels[labels.length - 2]) ? 3 : 2;
  return labels.slice(0, labels.length - reg).some((l) => TEST_WORD.test(l));
}

/** Canonical origin ("http://localhost:3000") of a URL or bare host[:port]; undefined for anything else. */
export function normalizeOrigin(s: string): string | undefined {
  const t = s.trim();
  if (!t) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `http://${t}`;
  try {
    const x = new URL(withScheme);
    if (x.protocol !== 'http:' && x.protocol !== 'https:') return undefined;
    if (x.username || x.password) return undefined;
    return x.origin.toLowerCase();
  } catch { return undefined; }
}

const originOf = (u: string): string | undefined => {
  try { const x = new URL(u); return x.protocol === 'http:' || x.protocol === 'https:' ? x.origin.toLowerCase() : undefined; } catch { return undefined; }
};

let daemonPort: number | undefined;
/** main.ts: the daemon's own port is never a test-orders origin. */
export function setDaemonPort(p: number) { daemonPort = p; }
const portOf = (origin: string) => { const x = new URL(origin); return Number(x.port || (x.protocol === 'https:' ? 443 : 80)); };

/** Why this origin can never be granted, or null. */
export function originProblem(origin: string): string | null {
  const o = normalizeOrigin(origin);
  if (!o) return `not an http(s) origin: ${origin}`;
  const host = new URL(o).hostname.toLowerCase();
  if (!isLocalTestHost(host) && !hostedLabelOk(host))
    return `${host} is neither a local test host (localhost, 127.0.0.1, [::1], *.localhost, *.test) nor a hosted test host with a staging/dev/test/qa/sandbox/preview label`;
  const p = portOf(o);
  const own = [daemonPort, Number(process.env.AUTOPILOT_PORT ?? 7777)].filter((x): x is number => Number.isFinite(x));
  if (isLocalTestHost(host) && own.includes(p)) return `port ${p} is Autopilot's own daemon`;
  return null;
}

// ---------------------------------------------------------------- grants (the human switch)

// P2 H4 (B1, wave H review): a stored grant is a convenience for LOCAL origins only (localhost, 127.0.0.1,
// [::1], *.localhost: a dev server on this machine, where a forged grant can do no harm outside it). A hosted test
// origin (staging/dev/... and *.test, which may resolve anywhere) also needs the approval PIN at the start of every run
// (`unlockHosted`, typed by the user in their own terminal); the unlock lives only in the daemon's memory. Stamps are an
// HMAC with a per-install key (test-orders.key, DPAPI-wrapped on Windows, protected by name like the wallet files)
// over the PIN record, origin, date and project, so copying the PIN hash is no longer enough to write one. A grant
// expires after GRANT_DAYS and is bound to the project folder (git root) it was given in.
export const GRANTS_FILE = () => path.join(paths.home, 'test-order-grants.json');
export const ORDERS_KEY_FILE = () => path.join(paths.home, 'test-orders.key');
export const GRANT_DAYS = 30;
type Grant = { origin: string; at: string; stamp: string; project?: string; v?: number };

/** Local origins: a stored grant is enough (no PIN per run). *.test is NOT local: it is a name, not this machine. */
export function isLocalOrigin(origin: string): boolean {
  const o = normalizeOrigin(origin);
  if (!o) return false;
  const h = new URL(o).hostname.toLowerCase();
  return isLocalTestHost(h) && !h.endsWith('.test');
}

let keyCache: { raw: string; key: Buffer } | null = null;
const PS = ['-NoProfile', '-NonInteractive', '-Command'];
/** The per-install grant key; created on the first grant. Null when it cannot be read (fails closed: no valid grants). */
function ordersKey(create: boolean): Buffer | null {
  let raw = '';
  try { raw = fs.readFileSync(ORDERS_KEY_FILE(), 'utf8').trim(); } catch { /* none yet */ }
  if (raw) {
    if (keyCache?.raw === raw) return keyCache.key;
    try {
      const j = JSON.parse(raw) as { keystore?: string; data?: string };
      let hex = '';
      if (j.keystore === 'dpapi') hex = execFileSync('powershell', [...PS, PS_UNPROTECT], { input: String(j.data ?? ''), encoding: 'utf8', windowsHide: true, timeout: 30_000, env: psEnv() }).trim();
      else if (j.keystore === 'file') hex = String(j.data ?? '');
      const key = Buffer.from(hex, 'hex');
      if (key.length !== 32) return null;
      keyCache = { raw, key };
      return key;
    } catch { return null; }
  }
  if (!create) return null;
  const key = randomBytes(32);
  const hex = key.toString('hex');
  const ks = process.platform === 'win32' && process.env.AUTOPILOT_WALLET_KEYSTORE !== 'file' ? 'dpapi' : 'file';
  let data = hex;
  try {
    if (ks === 'dpapi') data = execFileSync('powershell', [...PS, PS_PROTECT], { input: hex, encoding: 'utf8', windowsHide: true, timeout: 30_000, env: psEnv() }).trim();
  } catch { return null; }
  if (!/^[0-9a-f]+$/i.test(data)) return null;
  const text = JSON.stringify({ v: 1, keystore: ks, data });
  fs.mkdirSync(paths.home, { recursive: true });
  fs.writeFileSync(ORDERS_KEY_FILE(), text, { mode: 0o600 });
  keyCache = { raw: text, key };
  return key;
}

const normProject = (p: string) => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
/** The project a grant is bound to: the git root above `dir`, else `dir` itself. */
export function projectRoot(dir: string = process.cwd()): string {
  let d = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(d, '.git'))) return normProject(d);
    const up = path.dirname(d);
    if (up === d) return normProject(dir);
    d = up;
  }
}

function stampFor(g: Pick<Grant, 'origin' | 'at' | 'project'>, create = false): string {
  const pin = pinStamp();
  const key = ordersKey(create);
  if (!pin || !key) return '';
  return createHmac('sha256', key).update(`autopilot-test-orders|v2|${pin}|${g.origin}|${g.at}|${g.project ?? ''}`).digest('hex').slice(0, 32);
}
const stampOk = (g: Grant) => { const s = Buffer.from(stampFor(g)), x = Buffer.from(g.stamp); return s.length > 0 && s.length === x.length && timingSafeEqual(s, x); }; // P2 H4 review: byte lengths (a non-ASCII stamp must not throw)
const expired = (g: Grant, now = Date.now()) => !(Date.parse(g.at) > now - GRANT_DAYS * 86_400_000) || Date.parse(g.at) > now + 86_400_000;

function readGrants(): Grant[] {
  try {
    const j = JSON.parse(fs.readFileSync(GRANTS_FILE(), 'utf8'));
    return Array.isArray(j?.grants) ? j.grants.filter((g: Grant) => g && typeof g.origin === 'string' && typeof g.stamp === 'string' && typeof g.at === 'string') : [];
  } catch { return []; }
}
function writeGrants(gs: Grant[]) {
  fs.mkdirSync(paths.home, { recursive: true });
  const tmp = GRANTS_FILE() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ version: 2, note: 'Signed with a key edits by hand do not have; void when the PIN changes, after 30 days, or in another project. Hosted origins also need the PIN at the start of each run. Use autopilot orders allow|revoke.', grants: gs }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, GRANTS_FILE());
}

/** Grant an origin for test orders. Needs the approval PIN (typed by the user; never stored). `project`: the folder it is for. */
export function grantOrigin(pin: string, origin: string, project: string = projectRoot()): { ok: boolean; origin?: string; error?: string } {
  const o = normalizeOrigin(origin);
  const why = o ? originProblem(o) : `not an http(s) origin: ${origin}`;
  if (why) return { ok: false, error: why };
  const v = verifyPin(pin);
  if (!v.ok) return { ok: false, error: pinMessage(v) };
  const g = { origin: o!, at: new Date().toISOString(), project: normProject(project) };
  const stamp = stampFor(g, true);
  if (!stamp) return { ok: false, error: pinStamp() ? 'Autopilot could not create or read its grant key (test-orders.key).' : 'No approval PIN is set.' };
  writeGrants([...readGrants().filter((x) => x.origin !== o), { ...g, stamp, v: 2 }]);
  return { ok: true, origin: o! };
}
export function revokeOrigin(origin: string): boolean {
  const o = normalizeOrigin(origin) ?? origin;
  const gs = readGrants();
  const next = gs.filter((g) => g.origin !== o);
  if (next.length !== gs.length) writeGrants(next);
  for (const [id, u] of unlocks) if (u.origin === o) unlocks.delete(id);
  return next.length !== gs.length;
}
/** Grants with whether each is still valid (signed, current PIN, not expired, origin still allowed). */
export function listGrants(): { origin: string; at: string; project?: string; local: boolean; valid: boolean; expires: string; note?: string }[] {
  return readGrants().map((g) => {
    const why = !stampOk(g) ? 'void: the PIN changed, the grant is from an older version, or it was edited by hand; grant again'
      : expired(g) ? `expired (grants last ${GRANT_DAYS} days); grant again` : originProblem(g.origin);
    const local = isLocalOrigin(g.origin);
    const exp = Number.isFinite(Date.parse(g.at)) ? new Date(Date.parse(g.at) + GRANT_DAYS * 86_400_000).toISOString() : '';
    return { origin: g.origin, at: g.at, ...(g.project ? { project: g.project } : {}), local, valid: !why, expires: exp,
      ...(why ? { note: why } : !local ? { note: 'hosted test origin: every run asks your approval PIN at its start' } : {}) };
  });
}

// ---- hosted origins: the PIN at the start of each run (daemon memory only) ----
const UNLOCK_MS = 12 * 3600_000;
const unlocks = new Map<string, { origin: string; until: number }>();
const unlockId = (ticket: string) => createHash('sha256').update(`autopilot-orders-unlock|${ticket}`).digest('hex').slice(0, 32);
/** The id of a live run unlock for this ticket (the ticket itself is never stored). */
export function unlockIdFor(ticket: unknown): string | undefined {
  if (typeof ticket !== 'string' || !/^[0-9a-f]{48}$/.test(ticket)) return undefined;
  const id = unlockId(ticket);
  const u = unlocks.get(id);
  return u && u.until > Date.now() ? id : undefined;
}

/**
 * Why test orders on this origin are not allowed now, or null. `project`: the run's project (checked when given);
 * `unlockId`: the run's hosted unlock; `skipUnlock`: only the stored grant (before asking the PIN).
 */
export function grantProblem(origin: string, o: { project?: string; unlockId?: string; skipUnlock?: boolean } = {}): string | null {
  const n = normalizeOrigin(origin);
  if (!n) return `not an http(s) origin: ${origin}`;
  const op = originProblem(n);
  if (op) return op;
  const g = readGrants().find((x) => x.origin === n);
  if (!g) return `${n} is not granted. In your own terminal: autopilot orders allow ${n} (asks your approval PIN)`;
  if (!stampOk(g)) return `the grant for ${n} is void (the PIN changed, it is from an older version, or it was edited by hand). In your own terminal: autopilot orders allow ${n}`;
  if (expired(g)) return `the grant for ${n} from ${g.at.slice(0, 10)} expired (grants last ${GRANT_DAYS} days). In your own terminal: autopilot orders allow ${n}`;
  if (o.project && g.project && normProject(o.project) !== g.project && projectRoot(o.project) !== g.project)
    return `the grant for ${n} is for the project ${g.project}, not ${projectRoot(o.project)}. Run from that folder, or grant it here: autopilot orders allow ${n}`;
  if (!isLocalOrigin(n) && !o.skipUnlock) {
    const u = o.unlockId ? unlocks.get(o.unlockId) : undefined;
    if (!u || u.origin !== n || u.until <= Date.now()) return `${n} is a hosted test origin: test orders there need your approval PIN at the start of each run (typed in your own terminal)`;
  }
  return null;
}
export function isGranted(origin: string, unlock?: string): boolean { return grantProblem(origin, { ...(unlock ? { unlockId: unlock } : {}) }) === null; }
/** Which grant a run uses, for the run's first line. */
export function grantLine(origin: string): string {
  const n = normalizeOrigin(origin) ?? origin;
  const g = readGrants().find((x) => x.origin === n);
  return g ? `test orders on ${n}, granted ${g.at.slice(0, 10)}${g.project ? ` for ${g.project}` : ''}` : `test orders on ${n}`;
}

/** Daemon (POST /api/orders/unlock): the user's PIN unlocks a granted hosted origin for one run. Returns a ticket. */
export function unlockHosted(pin: unknown, origin: string): { ok: boolean; ticket?: string; error?: string } {
  const n = normalizeOrigin(origin);
  if (!n) return { ok: false, error: `not an http(s) origin: ${origin}` };
  if (isLocalOrigin(n)) return { ok: false, error: `${n} is a local origin: its stored grant is enough, no unlock needed` };
  const why = grantProblem(n, { skipUnlock: true });
  if (why) return { ok: false, error: why };
  const v = verifyPin(pin);
  if (!v.ok) return { ok: false, error: pinMessage(v) };
  const ticket = randomBytes(24).toString('hex');
  for (const [id, u] of unlocks) if (u.until <= Date.now()) unlocks.delete(id);
  unlocks.set(unlockId(ticket), { origin: n, until: Date.now() + UNLOCK_MS });
  logRow({ kind: 'unlock', origins: [n] });
  return { ok: true, ticket };
}
/** End a run's unlock (POST /api/orders/lock). */
export function lockHosted(ticket: unknown): boolean {
  if (typeof ticket !== 'string') return false;
  return unlocks.delete(unlockId(ticket));
}

// ---------------------------------------------------------------- the task

/** `unlock` (a run ticket) only on the way in (POST /api/tasks); the stored task keeps `unlockId` (P2 H4). */
export type TestOrdersSpec = { origins: string[]; unlock?: string; unlockId?: string };
export type TestOrdersState = { downgraded?: string; orders: number };
/** Consecutive single-digit key presses per task (never on the persisted task: it could hold a card number). */
const digitBuf = new Map<string, string>();
type TOTask = Pick<Task, 'id'> & { testOrders?: TestOrdersSpec; testOrdersState?: TestOrdersState; params?: Record<string, unknown> };
/** P2 H4 (Should 2): the order cap scales with the sections of a lean session (ORDER_CAP per section). */
export const capOf = (t: unknown): number => {
  const secs = (t as TOTask)?.params?.leanSections;
  return ORDER_CAP * (Array.isArray(secs) && secs.length > 1 ? Math.min(secs.length, 8) : 1);
};
/** P2 H4: what a task stores from a validated spec (the ticket is swapped for its id). */
export function storedTestOrders(spec: TestOrdersSpec): TestOrdersSpec {
  const id = unlockIdFor(spec.unlock);
  return { origins: spec.origins, ...(id ? { unlockId: id } : {}) };
}

export const isTestOrders = (t: unknown): boolean => !!t && typeof t === 'object' && !!(t as TOTask).testOrders;
const origins = (t: TOTask) => (t.testOrders?.origins ?? []).map((o) => normalizeOrigin(o)).filter((o): o is string => !!o);
function stateOf(t: TOTask): TestOrdersState {
  if (!t.testOrdersState || typeof t.testOrdersState !== 'object') t.testOrdersState = { orders: 0 };
  return t.testOrdersState;
}
export const testOrdersState = (t: unknown): TestOrdersState | undefined => (isTestOrders(t) ? stateOf(t as TOTask) : undefined);

/** Is this top-page URL inside the task's granted origins? about:blank is neutral; anything unparsable is outside. */
export function urlAllowed(t: unknown, url: string | undefined): boolean {
  if (!url) return false;
  if (url === 'about:blank') return true;
  const o = originOf(url);
  // the grant is re-checked on every call: a revoke or a PIN change stops a running task
  return !!o && isTestOrders(t) && origins(t as TOTask).includes(o) && !originProblem(o) && isGranted(o, (t as TOTask).testOrders?.unlockId); // P2 H4: + run unlock
}

const HTTP_URL = /https?:\/\/[^\s"'<>)\]]+/gi;
/** Validation at task creation (POST /api/tasks). Returns an error, or null. */
export function validateTestOrders(spec: { kind?: string; intent?: string; flowId?: string; provision?: unknown; site?: string; goal: string; source?: string; testOrders?: TestOrdersSpec }): string | null {
  const to = spec.testOrders;
  if (!to) return null;
  if (spec.kind !== 'scenario') return 'testOrders: only scenario tests (suite, verify, bench) can place test orders';
  if (spec.provision || spec.intent === 'hands' || spec.flowId) return 'testOrders: not with hands mode, provisioning or a pinned learned flow';
  if (spec.source === 'mcp') return 'testOrders: not from the plugin MCP tools';
  if (BROWSER !== 'playwright') return 'testOrders: needs Autopilot\'s own browser (AUTOPILOT_BROWSER=playwright)';
  if (realChromeConsented()) return 'testOrders: not while real-Chrome mode is on (your own browser holds saved cards and logins); autopilot browser use-own';
  const os = (to.origins ?? []).map((o) => normalizeOrigin(o));
  if (!os.length || os.some((o) => !o)) return 'testOrders: origins must be http(s) origins';
  const uid = unlockIdFor(to.unlock); // P2 H4: hosted origins need this run's PIN unlock
  for (const o of os as string[]) {
    const why = grantProblem(o, uid ? { unlockId: uid } : {});
    if (why) return `testOrders: ${why}`;
  }
  // every place the task names must be inside the granted origins (no multi-host goals)
  const named = [...(spec.goal.match(HTTP_URL) ?? []), ...(spec.site && /^https?:\/\//i.test(spec.site) ? [spec.site] : [])].map((u) => u.replace(/[.,;:!?]+$/, ''));
  for (const u of named) { const o = originOf(u); if (!o || !(os as string[]).includes(o)) return `testOrders: the task names ${u.slice(0, 80)}, which is not a granted origin`; }
  if (spec.site && !/^https?:\/\//i.test(spec.site)) {
    const h = spec.site.toLowerCase().replace(/:\d+$/, '').replace(/\/.*$/, '');
    if (!(os as string[]).some((o) => new URL(o).hostname === h)) return `testOrders: site ${spec.site} is not a granted origin`;
  }
  return null;
}

// ---------------------------------------------------------------- downgrade, log, bus

let bus: Bus | null = null;
/** The bus for toasts (the internalTools hook sets it in the daemon; tests set it directly). */
export function setTestOrdersBus(b: Bus | null) { bus = b; }
export const TEST_ORDERS_LOG = () => path.join(paths.home, 'test-orders.jsonl');
const LOG_MAX = 2_000_000; // P2 H4 (nit): bounded; the older half moves to test-orders.jsonl.1
function logRow(row: Record<string, unknown>) {
  try {
    fs.mkdirSync(paths.home, { recursive: true });
    try { if (fs.statSync(TEST_ORDERS_LOG()).size > LOG_MAX) fs.renameSync(TEST_ORDERS_LOG(), TEST_ORDERS_LOG() + '.1'); } catch { /* none yet */ }
    fs.appendFileSync(TEST_ORDERS_LOG(), JSON.stringify({ ts: Date.now(), ...row }) + '\n');
  } catch { /* best effort: the decision stands */ }
}
/** P2 H4 (nit): where a URL goes, for messages and the log: its origin, else only its scheme (never 60 chars of it). */
const where = (u: string): string => originOf(u) ?? (/^([a-z][a-z0-9+.-]*):/i.exec(u)?.[1]?.toLowerCase() ?? 'an unparsable') + ' address';

/**
 * P2 H4 (Should 2): did the harness (not the app) stop test orders in this task? The downgrade time and reason, and the
 * times of refused order steps (the cap, a dry run). The suite runner reports a failed flow after these as a harness
 * error, not an app bug.
 */
export function testOrdersHarness(taskId: string): { downgradedAt?: number; reason?: string; refusedAt: number[]; orderAt: number[] } {
  const out: { downgradedAt?: number; reason?: string; refusedAt: number[]; orderAt: number[] } = { refusedAt: [], orderAt: [] };
  let text = '';
  try { text = fs.readFileSync(TEST_ORDERS_LOG(), 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    if (!line.includes(taskId)) continue;
    try {
      const r = JSON.parse(line);
      if (r.taskId !== taskId) continue;
      if (r.kind === 'downgraded' && out.downgradedAt === undefined) { out.downgradedAt = r.ts; out.reason = r.reason; }
      if (r.kind === 'refused') out.refusedAt.push(r.ts);
      if (r.kind === 'order') out.orderAt.push(r.ts); // P2 H4 review: a re-run after an order would order again
    } catch { /* skip */ }
  }
  return out;
}
const refused = (t: TOTask, reason: string) => logRow({ taskId: t.id, kind: 'refused', reason });

/** Turn the rest of this task into a dry run (sticky). */
export function downgrade(t: unknown, why: string) {
  if (!isTestOrders(t)) return;
  const s = stateOf(t as TOTask);
  if (s.downgraded) return;
  s.downgraded = why.slice(0, 200);
  logRow({ taskId: (t as TOTask).id, kind: 'downgraded', reason: s.downgraded });
  bus?.emit({ t: 'toast', level: 'warn', text: `Test orders turned off for this task (dry run from now on): ${s.downgraded}`, task: (t as TOTask).id } as never);
}

/** Per task ids: test orders placed and why test orders were turned off (from test-orders.jsonl). */
export function testOrdersSummary(taskIds: string[]): { placed: number; downgraded: string[] } {
  const ids = new Set(taskIds);
  let placed = 0;
  const downgraded: string[] = [];
  let text = '';
  try { text = fs.readFileSync(TEST_ORDERS_LOG(), 'utf8'); } catch { return { placed, downgraded }; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (!ids.has(r.taskId)) continue;
      if (r.kind === 'order') placed++;
      else if (r.kind === 'downgraded' && typeof r.reason === 'string') downgraded.push(r.reason);
    } catch { /* skip */ }
  }
  return { placed, downgraded };
}

// ---------------------------------------------------------------- the gate (async, gate.ts browserGate)

const CODE = /evaluate|run_code|javascript/i;
const URL_KEYS = new Set(['url', 'href']);
const BANK_APPROVE = /(?<![\p{L}\p{N}_])(approve|authori[sz]e|verify|verifiser|godkjenn|bekreft|confirm|bestätigen|freigeben)(?![\p{L}\p{N}_])/iu;
const LABEL_KEYS = ['element', 'action_summary', 'description', 'text', 'name', 'label'];
export const ORDER_CAP = 4;

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => strings(x, out));
  return out;
}
function urlValues(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach((x) => urlValues(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (URL_KEYS.has(k) && typeof x === 'string') out.push(x); else urlValues(x, out); }
  return out;
}
function substitute(v: unknown, errors: string[]): unknown {
  if (typeof v === 'string') return v.replace(TESTCARD, (_m, brand: string, field?: string) => {
    const val = testcardField(brand, field);
    if (val === undefined) { errors.push(`unknown test card "${brand}${field ? '/' + field : ''}" (brands: ${Object.keys(TEST_CARDS).join(', ')}; fields: number, exp, exp_month, exp_year, cvc, zip, name)`); return ''; }
    return val;
  });
  if (Array.isArray(v)) return v.map((x) => substitute(x, errors));
  if (v && typeof v === 'object') { const o: Record<string, unknown> = {}; for (const [k, x] of Object.entries(v)) o[k] = substitute(x, errors); return o; }
  return v;
}
const VAULT = /\{\{\s*vault:([a-z0-9.\-]+)\/([a-z0-9_\-]+)\s*\}\}/gi;
const withVaultValues = (s: string) => s.replace(VAULT, (_m, site: string, field: string) => { try { return vaultGet(site, field) ?? ''; } catch { return ''; } });

/** Profile facts in typed text (refused on every host in a test-orders task; the fake test identity is fine). */
function profileHit(values: string[]): string | null {
  const f = profileFacts(readProfile());
  for (const raw of values) {
    const v = raw.toLowerCase();
    const words = new Set(v.split(/[^\p{L}\p{N}@.+-]+/u).filter(Boolean));
    const digits = v.replace(/\D/g, '');
    if (f.names.some((n) => words.has(n) && !TEST_IDENTITY.name.toLowerCase().split(' ').includes(n))) return "the profile's name";
    if (f.mobileDigits && digits.length >= 8 && digits.includes(f.mobileDigits)) return "the profile's phone number";
    if (f.emails.some((e) => v.includes(e))) return "the profile's email";
    if (f.streets.some((s) => v.includes(s))) return "the profile's address";
  }
  return null;
}

/** The single key a press_key / computer key action types, if it is one digit. */
function keyDigit(tool: string, input: Input): string | null | undefined {
  const act = String(typeof input.action === 'string' ? input.action : tool).toLowerCase();
  if (!/key/.test(act)) return undefined;
  const k = typeof input.key === 'string' ? input.key : typeof input.text === 'string' ? input.text : '';
  const m = /^(?:Digit|Numpad)?(\d)$/.exec(k.trim());
  return m ? m[1] : null;
}

type PageReader = { currentPage: (id?: string) => Promise<Page | null>; bankChallengeShowing: (p: Page) => Promise<boolean> };
let testReader: PageReader | null = null;
/** tests: a fake browser page. */
export function _setPageReader(r: PageReader | null) { testReader = r; }
async function pageReader(): Promise<PageReader | null> {
  if (testReader) return testReader;
  try { const ev = await import('./evidence.js'); return { currentPage: ev.currentPage, bankChallengeShowing: ev.bankChallengeShowing }; } catch { return null; }
}

// main-frame navigations to other origins are aborted while the task runs (best effort; result parsing is the backup)
const routes = new Map<string, { ctx: BrowserContext; handler: (r: Route) => Promise<void> }>();
async function ensureRoute(t: TOTask, page: Page) {
  const ctx = page.context();
  const cur = routes.get(t.id);
  if (cur?.ctx === ctx) return;
  if (cur) await cur.ctx.unroute('**/*', cur.handler).catch(() => {});
  const handler = async (route: Route) => {
    let fetched = false; // P2 H4 (Should 5): once Node sent the request, the browser never sends it again
    try {
      const req = route.request();
      if (routes.get(t.id)?.handler === handler && req.isNavigationRequest() && !req.frame().parentFrame()) {
        if (!urlAllowed(t, req.url())) {
          downgrade(t, `the page tried to open ${where(req.url())}, which is not a granted origin`);
          return await route.abort('blockedbyclient');
        }
        // follow redirects ourselves: a 30x from the granted origin to another one (a 307/308 would re-send a form
        // POST there) is aborted; anything else is handed to the browser as it came
        fetched = true;
        const resp = await route.fetch({ maxRedirects: 0, timeout: 120_000 });
        const loc = resp.status() >= 300 && resp.status() < 400 ? resp.headers()['location'] : undefined;
        if (loc) {
          let next = loc;
          try { next = new URL(loc, req.url()).href; } catch { /* unparsable: outside */ }
          if (!urlAllowed(t, next)) {
            downgrade(t, `the app redirected to ${where(next)}, which is not a granted origin`);
            return await route.abort('blockedbyclient');
          }
        }
        return await route.fulfill({ response: resp });
      }
    } catch { /* fall through: the page check before every write is the backstop */ }
    if (fetched) return route.abort('failed').catch(() => {}); // P2 H4: a fallback would POST the order form a second time
    return route.fallback().catch(() => {});
  };
  routes.set(t.id, { ctx, handler });
  await ctx.route('**/*', handler).catch(() => { routes.delete(t.id); });
}
async function dropRoute(taskId: string) {
  const cur = routes.get(taskId);
  routes.delete(taskId);
  if (cur) await cur.ctx.unroute('**/*', cur.handler).catch(() => {});
}

/**
 * P2 eval-fix: is the clicked element on the page's top frame? Plain "e12" refs are top-frame refs (as before). A
 * frame-prefixed ref ("f47e119", seen live with @playwright/mcp 0.0.86) is first resolved by aria-ref on this page;
 * when this Page object can't resolve the MCP's refs, the element's accessible name must match a button or link in the
 * top frame and in no child frame. Any error, timeout or ambiguity -> false (the click is refused).
 */
export async function inTopFrame(page: Page, ref: string, element = ''): Promise<boolean> {
  if (/^e\d+$/.test(ref)) return true;
  if (!/^f\d+e\d+$/.test(ref)) return false;
  const within = <T>(p: Promise<T>, fallback: T) => Promise.race([p.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), 2000))]);
  try {
    const top = await within(page.locator(`aria-ref=${ref}`).evaluate(() => window === window.top), null as boolean | null);
    if (top !== null) return top;
    const name = element.trim();
    if (name.length < 2) return false;
    const count = async (f: { getByRole: Page['getByRole'] }) =>
      (await within(f.getByRole('button', { name }).count(), -1)) + (await within(f.getByRole('link', { name }).count(), -1));
    const main = page.mainFrame();
    if ((await count(main)) < 1) return false;
    for (const f of page.frames()) {
      if (f === main) continue;
      const n = await count(f);
      if (n !== 0) return false; // a child frame also has it, or could not be checked
    }
    return true;
  } catch { return false; }
}

/**
 * P2 eval-fix: the element a click acts on. @playwright/mcp 0.0.86 names it `target` (a snapshot ref, or "a unique element
 * selector"); older versions and tests use `ref`. Both present and different -> '' (refused): never judge one key while
 * the browser acts on the other. A selector is not a ref shape, so inTopFrame refuses it.
 */
export function snapshotRefOf(input: Input): string {
  const t = typeof input.target === 'string' ? input.target : undefined;
  const r = typeof input.ref === 'string' ? input.ref : undefined;
  if (t !== undefined && r !== undefined && t !== r) return '';
  return t ?? r ?? '';
}

/** Live-payment markers and processor frames with no test evidence on the page. Returns a reason, or null. Fails closed. */
async function liveMarkers(page: Page, strict = true): Promise<string | null> { // P2 H4 review: strict = order steps (frame rule too)
  let isPaymentFrameUrl: (u: string) => boolean;
  try { isPaymentFrameUrl = (await import('./browser-host.js')).isPaymentFrameUrl; } catch { return 'Autopilot could not load its payment-frame check'; }
  let html: string;
  try { html = await page.content(); } catch { return 'Autopilot could not read the page to check for live payment keys'; }
  if (/\b(pk|rk)_live_[A-Za-z0-9]/.test(html.slice(0, 3_000_000))) return 'the page holds a live payment key (pk_live_)';
  const testKeyOnPage = /\bpk_test_[A-Za-z0-9]/.test(html);
  for (const f of page.frames()) {
    const u = f.url();
    if (/\b(pk|rk)_live_/.test(u)) return 'a payment frame uses a live key';
    const h = hostOf(u);
    if (!h || isLocalTestHost(h) || f === page.mainFrame()) continue;
    // test evidence: a test key in the frame URL or on the page, or a sandbox / playground / test host label
    const testHost = h.split('.').some((l) => /^(sandbox|playground|test|staging)[a-z0-9-]*$/.test(l));
    if (strict && isPaymentFrameUrl(u) && !testHost && !/\bpk_test_[A-Za-z0-9]/.test(u) && !testKeyOnPage)
      return `a payment frame on ${h} shows no test-mode marker`;
  }
  return null;
}

export type TestOrdersGateResult = { deny: string } | { input: Input } | null;
const finalCleared = new WeakSet<object>();
/** gate.ts: this input is a final click that passed every test-orders page check. */
export const isClearedFinal = (input: object) => finalCleared.has(input);
const ENTER = /^(enter|return|numpadenter)$/i;
/** Page states that are not another origin (a dev server restarting shows Chrome's error page). */
const NEUTRAL_PAGE = /^(about:blank|chrome-error:\/\/chromewebdata\/?)$/i;

/** Absolute URL of a navigate argument: scheme-less "localhost:3000/x" is http, any other scheme stays as it is. */
function navUrl(u: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(u) || /^(javascript|data|blob|file|about|mailto|chrome|view-source):/i.test(u) ? u : `http://${u}`;
}

/**
 * gate.ts browserGate, for every browser call of a test-orders task (null for other tasks, before any await). Navigation
 * off the granted origins is refused (and downgrades); writes need the real page and every tab on a granted origin;
 * scripts are refused; typing is scanned for real card numbers and profile data; {{testcard:...}} is substituted; a
 * final click (judged on the substituted input) gets its page checks.
 */
export async function testOrdersGate(task: unknown, tool: string, input: Input, cls: 'read' | 'write' | 'unknown', isFinal: (tool: string, input: Input) => boolean,
  /** P2 M1: the page's own view of the element (server/page-truth.ts): its names, top frame, unnamed */
  judged?: { view: Input; inTop: boolean; unnamed: boolean }): Promise<TestOrdersGateResult> {
  if (!isTestOrders(task)) return null;
  const t = task as TOTask;
  const s = stateOf(t);
  const deny = (m: string) => ({ deny: `Test orders: ${m}` });
  if (strings(input).some((x) => ANY_CARD.test(x))) { downgrade(t, 'a wallet card placeholder was used'); return deny('the wallet is never used in a test-orders run. Use {{testcard:visa}} (published test numbers) or a non-card test payment.'); }
  if (urlValues(input).some((u) => ANY_TESTCARD.test(u))) return deny('test card values go into fields, never into URLs.');
  if (BROWSER !== 'playwright' || realChromeConsented()) { downgrade(t, 'not Autopilot\'s own browser'); if (cls !== 'read') return deny('only in Autopilot\'s own browser window.'); }
  for (const u of urlValues(input)) {
    const abs = navUrl(u);
    if (!urlAllowed(t, abs)) {
      downgrade(t, `navigation to ${where(abs)}, which is not a granted origin`);
      return deny(`${where(abs)} is not a granted origin (${origins(t).join(', ')}). A test-orders run stays on the app; it is a dry run from now on.`);
    }
  }
  const reader = await pageReader();
  const page = reader ? await reader.currentPage(t.id).catch(() => null) : null;
  if (page) await ensureRoute(t, page);
  if (cls === 'read') return null;

  // ----- writes (and unknown tools) -----
  if (CODE.test(tool) || strings(input.actions ?? []).some((x) => CODE.test(x))) return deny('scripts (evaluate / run_code) are not allowed in a test-orders run. Use clicks and typing.');
  if (!page) return deny('Autopilot cannot see the browser page to check its origin. Navigate to the app first (or this browser mode is not supported).');
  const top = page.url();
  if (NEUTRAL_PAGE.test(top)) return deny('the page is blank or an error page (is the dev server running?). Navigate to the app first.');
  if (!urlAllowed(t, top)) {
    downgrade(t, `the page is on ${where(top)}, which is not a granted origin`);
    return deny(`this page (${where(top)}) is not a granted origin (${origins(t).join(', ')}). Nothing that changes state is done outside it.`);
  }
  const strays = page.context().pages().filter((p) => !p.isClosed() && !urlAllowed(t, p.url()) && !NEUTRAL_PAGE.test(p.url()) && !/^(chrome|edge|devtools):/i.test(p.url()));
  if (strays.length) return deny(`another tab is open on ${originOf(strays[0].url()) ?? 'another site'}. Close it (browser_tabs close) first; test orders only run with every tab on the granted origin.`);

  // typed values: test cards only, no profile data, vault values included (each field alone, then split card fields)
  const fields = [...typedFields(tool, input).map((f) => withVaultValues(f.value)), ...(typeof input.promptText === 'string' ? [input.promptText] : [])];
  const real = fields.flatMap((f) => realCardNumbersIn(f));
  const short = fields.map((f) => f.replace(/[\s-]/g, '')).filter((f) => /^\d{2,6}$/.test(f));
  if (short.length >= 3) real.push(...realCardNumbersIn(short.join('')));
  const kd = keyDigit(tool, input);
  // P2 H4 (nit): short digit chunks typed one call at a time (a card number in four type calls) build the number too
  const tf = typedFields(tool, input);
  const one = tf.length === 1 ? withVaultValues(tf[0].value).replace(/[\s-]/g, '') : '';
  const chunk = kd ? kd : kd === undefined && /^\d{1,6}$/.test(one) ? one : null;
  if (!chunk) digitBuf.delete(t.id); // only consecutive digit presses / chunks build a number
  else {
    const buf = ((digitBuf.get(t.id) ?? '') + chunk).slice(-19);
    digitBuf.set(t.id, buf);
    if (buf.length >= 13 && !isTestPrefix(buf) && realCardNumbersIn(buf).length) real.push('typed key by key'); // the buffer stays: every further digit is refused too
  }
  if (real.length) return deny('only published processor test card numbers can be typed (e.g. {{testcard:visa}}). A real card number is never typed in a test-orders run.');
  const prof = profileHit(fields);
  if (prof) return deny(`${prof} is real personal data. Use the fake test identity (${TEST_IDENTITY.name}, ${TEST_IDENTITY.street}, ${TEST_IDENTITY.postalCode} ${TEST_IDENTITY.city}) and your own inbox.`);
  const errors: string[] = [];
  const out = substitute(input, errors) as Input;
  if (errors.length) return deny(errors.join('; '));

  const rawKey = String(out.key ?? out.text ?? '');
  const keyText = rawKey.trim().split('+').pop() ?? '';
  // P2 H4: Space on a focused button presses it too; a newline anywhere in typed text, a raw key or a form value
  // (slowly: true types it as Enter) submits the form
  const enter = (/key/i.test(String(out.action ?? tool)) && (ENTER.test(keyText) || /^(space|spacebar)$/i.test(keyText) || /^ +$/.test(rawKey) || /[\r\n]/.test(rawKey)))
    || strings(out.actions ?? []).some((x) => ENTER.test(x.trim()) || /[\r\n]/.test(x))
    || (/type/i.test(String(out.action ?? tool)) && typeof out.text === 'string' && /[\r\n]/.test(out.text))
    || typedFields(tool, out).some((f) => /[\r\n]/.test(f.value));
  const submitLike = out.submit === true || enter;
  const jv = judged?.view ?? out; // P2 M1: classify on the page's names, act on the real input
  const finalClick = isFinal(tool, jv);
  // P2 H4 (Should 1): not label-based. A click that is not a known reversible click, on a checkout-like page, may place
  // the order ("Buy now", "Kjøp", a coordinate): it is treated as one (snapshot ref, cap, page checks, counted).
  const act = String(out.action ?? tool).toLowerCase();
  const isClick = /click/.test(act) || strings(out.actions ?? []).some((x) => /click/i.test(x));
  const reversible = isReversibleClick(tool, jv) && !judged?.unnamed; // P2 M1
  const typingOnly = !isClick && !Array.isArray(out.actions) && /type|fill|select_option|press_key|key/.test(act) && !submitLike;
  const label = [...LABEL_KEYS, 'page_names'].map((k) => jv[k]).filter((v) => typeof v === 'string').join(' '); // P2 M1
  const checkoutPage = checkoutLike(top);
  const orderish = !finalClick && checkoutPage && ((isClick && !reversible && (!label || (ORDERISH.test(label) && !NOT_ORDER.test(label)))) || submitLike);
  // after a downgrade: only reads, navigation on the app, reversible clicks and typing without submitting
  if (s.downgraded && !reversible && !typingOnly) {
    refused(t, 'dry run');
    return deny(`test orders were turned off for this task (${s.downgraded}): it is a dry run now. Only reading, navigating on the app, reversible clicks (add to cart, menus, pages) and typing without submitting; no pay/place-order, no Enter. finish_task with what you saw.`);
  }
  const cap = capOf(t);
  // Enter and submit: true can send the order form without a "final click": same page checks, never in a dry run
  if (finalClick || submitLike || orderish) {
    if ((finalClick || orderish) && Array.isArray(out.actions)) return deny('press the final order button on its own (one click action, not inside a batch).');
    if (finalClick || (orderish && isClick)) {
      const ref = snapshotRefOf(out);
      // P2 eval-fix: the MCP may prefix refs with a frame counter ("f47e119") for a top-page button, so the shape alone
      // can't tell; inTopFrame resolves it (ref, else the element's name in the top frame only) and fails closed.
      // P2 M1: when the page was read, its own top-frame fact (the element and what a click on it would hit)
      if (!(judged ? judged.inTop && /^(f\d+)?e\d+$/.test(ref) : await inTopFrame(page, ref, typeof out.element === 'string' ? out.element : ''))) return deny(`${finalClick ? 'the final order click' : 'a click that may place the order (checkout page)'} must use a snapshot ref on the app's own page (not a coordinate, not inside an iframe).`);
      if (out.doubleClick === true || (Array.isArray(out.modifiers) && out.modifiers.length)) return deny('no double-click or modifier keys on the final order button: click it once per call.');
    }
    if ((finalClick || orderish) && s.orders >= cap) { refused(t, 'cap'); return deny(`already ${s.orders} test orders in this task (the cap of ${cap}). Report what you saw; the harness stopped here, not the app.`); }
    const live = await liveMarkers(page);
    if (live) return deny(`${live}: this does not look like test mode. Nothing is submitted; report it.`);
    liveSeen(t.id).add(top);
    if (s.orders > 0 && reader && (await Promise.race([reader.bankChallengeShowing(page).catch(() => true), new Promise<boolean>((r) => setTimeout(() => r(true), 1500))])))
      return deny('a bank / 3-D Secure approval is showing: test orders do not handle those. Report it.');
  } else if (!reversible && !typingOnly && !liveSeen(t.id).has(top)) {
    // P2 H4: every page gets the live-key check before its first state-changing write, whatever the label says
    const live = await liveMarkers(page, false); // live keys only: Stripe.js frames on ordinary pages are fine
    if (live) { refused(t, 'live key'); return deny(`${live}: this does not look like test mode. Nothing is changed; report it.`); }
    liveSeen(t.id).add(top);
  }
  if (orderish && !isClick) { // Enter / submit: counted here (clicks are counted in testOrderClick, like a labelled final click)
    s.orders++;
    logRow({ taskId: t.id, kind: 'order', n: s.orders, via: submitLike ? 'submit' : 'click', origins: origins(t), label: label.replace(/\d{6,}/g, '…').slice(0, 80) });
  }
  const fresh = { ...out };
  if (finalClick || (orderish && isClick)) finalCleared.add(fresh); // P2 H4: an order-like click is allowed (and counted) like the final click
  return { input: fresh };
}
// P2 H4 review: whole path segments (and hash-route segments), never the query: /account/orders and ?orderBy= are not
// checkout pages
const CHECKOUT_SEG = /^(checkout|check-out|kasse|kassen|betal|betaling|payment|pay|order|ordre|place-order|bestill|bestilling|confirm|purchase|cart|handlekurv|basket)$/i;
function checkoutLike(u: string): boolean {
  let p = '';
  try { const x = new URL(u); p = `${x.pathname}/${x.hash.replace(/^#/, '').split('?')[0]}`; } catch { return false; }
  return p.split('/').some((s) => CHECKOUT_SEG.test(s));
}
const NOT_ORDER = /(?<![\p{L}\p{N}_])(delete|remove|slett|fjern|cancel|avbryt|e-?mail|e-post|address|adresse|coupon|kupong)(?![\p{L}\p{N}_])/iu;
const ORDERISH = /(?<![\p{L}\p{N}_])(buy|kjøp|kjop|complete|fullfør|submit|send inn|place|confirm|bekreft|pay|betal|bestill|order|ordre|purchase|godkjenn)(?![\p{L}\p{N}_])/iu;
const liveChecked = new Map<string, Set<string>>();
const liveSeen = (id: string) => { let x = liveChecked.get(id); if (!x) { x = new Set(); liveChecked.set(id, x); } return x; };

/**
 * purchase.ts purchaseGate for a test-orders task: the final click (allowed only when testOrdersGate cleared this very
 * input as a final click), bank approvals after a test order (denied), anything else -> null (the normal gate decides).
 * Never opens a purchase, never writes the spend ledger.
 */
export function testOrderClick(task: unknown, finalClick: boolean, tool: string, input: Input, view: Input = input): PermissionResult | null { // P2 M1: + view
  const t = task as TOTask;
  const s = stateOf(t);
  const label = [...LABEL_KEYS, 'page_names'].map((k) => view[k]).filter((v) => typeof v === 'string').join(' '); // P2 M1: the page's names
  if (!finalClick && !finalCleared.has(input)) {
    if (s.orders > 0 && (/click/i.test(String(input.action ?? tool)) || isActingCall(tool, input)) && BANK_APPROVE.test(label))
      return { behavior: 'deny', message: 'Test orders: a bank / 3-D Secure approval after a test order is not in scope. Report it.' };
    return null;
  }
  if (!finalCleared.has(input)) return { behavior: 'deny', message: 'Test orders: this click was not checked against the page (replays and scripts cannot place test orders).' };
  if (s.downgraded) { refused(t, 'dry run'); return { behavior: 'deny', message: `dryRun: test orders were turned off for this task (${s.downgraded}). Do not press pay/place-order; finish_task with what you saw.` }; }
  if (s.orders >= capOf(t)) { refused(t, 'cap'); return { behavior: 'deny', message: `Test orders: the cap of ${capOf(t)} per task is reached.` }; } // P2 H4: per lean section
  finalCleared.delete(input);
  s.orders++;
  logRow({ taskId: t.id, kind: 'order', n: s.orders, origins: origins(t), label: label.replace(/\d{6,}/g, '…').slice(0, 80) });
  return { behavior: 'allow', updatedInput: input };
}

// ---------------------------------------------------------------- results: page URLs (sticky downgrade)

function headerUrls(output: unknown): string[] {
  const texts: string[] = [];
  const walk = (x: unknown) => {
    if (typeof x === 'string') texts.push(x);
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === 'object') {
      const o = x as Record<string, unknown>;
      if (o.type === 'text' && typeof o.text === 'string') texts.push(o.text);
      else if (Array.isArray(o.content)) walk(o.content);
    }
  };
  walk(output);
  const out: string[] = [];
  for (const t of texts) {
    // the tool's own header only (first match per text block), never page text further down
    const nav = /^\s*Navigated to\s+(\S+)/i.exec(t);
    const head = /(?:^|\n)[ \t]*-?[ \t]*Page URL:[ \t]*(\S+)/i.exec(t);
    if (nav) out.push(nav[1]); else if (head) out.push(head[1]);
  }
  return out;
}

/** Guard after check: a result on another origin turns the task into a dry run and says so. */
export function testOrdersAfter(tool: string, _input: Input, output: unknown, ctl: TaskControl | null): unknown {
  if (!ctl || !isTestOrders(ctl.task) || !/playwright|browser_/i.test(tool)) return output;
  const t = ctl.task as unknown as TOTask;
  const off = headerUrls(output).find((u) => !urlAllowed(t, u) && !NEUTRAL_PAGE.test(u)); // a dev-server error page is not another origin
  if (!off) return output;
  const was = stateOf(t).downgraded;
  downgrade(t, `the browser reached ${where(off)}, which is not a granted origin`);
  if (was) return output;
  const note = { type: 'text', text: `[Autopilot: this page is not on the test-orders origin (${origins(t).join(', ')}). Test orders are off for the rest of this task: it is a dry run now. Do not press pay/place-order.]` };
  if (Array.isArray(output)) return [...output, note];
  if (output && typeof output === 'object' && Array.isArray((output as { content?: unknown }).content)) return { ...(output as object), content: [...(output as { content: unknown[] }).content, note] };
  return output;
}
/** Guard check before the whole chain (the wallet guard would deny a card placeholder first, without turning test
 * orders off). Registered by server/test-orders-hooks.ts. */
export async function testOrdersCardCheck(_tool: string, input: Input, ctl: TaskControl | null): Promise<string | null> {
  if (!ctl || !isTestOrders(ctl.task) || !strings(input ?? {}).some((x) => ANY_CARD.test(x))) return null;
  downgrade(ctl.task, 'a wallet card placeholder was used');
  return 'Test orders: the wallet is never used in a test-orders run. Use {{testcard:visa}} (published test numbers) or a non-card test payment.';
}

// ---------------------------------------------------------------- hooks: prompt line, toast, cleanup

export function testOrdersPromptLine(task: unknown): string | undefined {
  if (!isTestOrders(task)) return undefined;
  const t = task as TOTask;
  const id = TEST_IDENTITY;
  return `TEST ORDERS ON ${origins(t).join(', ')} (the developer's own test app, granted with their PIN). You may press the final place-order button there, ` +
    `once per call, with a snapshot ref, to test what happens after an order (confirmation page, email, double submit). Payment: invoice or another non-card test method, or a published test card: ` +
    `type {{testcard:visa}} (number), {{testcard:visa/exp}}, {{testcard:visa/cvc}}, {{testcard:visa/zip}} (also mastercard, amex, decline). Never the wallet ({{card:...}}), never request_purchase, never real personal data: ` +
    `use the fake test identity (name "${id.name}", mobile "${id.mobile}", street "${id.street}", postal code "${id.postalCode}", city "${id.city}") and your own inbox. No scripts. ` +
    `If the browser leaves these origins, the rest of the task is a dry run. finish_task data: include testOrders (how many orders you placed) and what each showed.`;
}

/** Hooks (registered by server/test-orders-hooks.ts, imported from plugins.ts: this module has no import-time side
 * effects, because purchase.ts imports it inside the guard/wallet/purchase import cycle). */
export const testOrdersHooks: TaskHooks = {
  onTaskStart(ctl) {
    if (!isTestOrders(ctl.task)) return;
    stateOf(ctl.task as unknown as TOTask);
    bus?.emit({ t: 'toast', level: 'info', text: `Test orders on ${origins(ctl.task as unknown as TOTask).join(', ')}: the final order button may be pressed there with test values only (no real money).`, task: ctl.task.id } as never);
  },
  onTaskEnd(task) { void dropRoute(task.id); digitBuf.delete(task.id); liveChecked.delete(task.id); },
  promptLines(task) { const l = testOrdersPromptLine(task); return l ? [l] : []; },
  internalTools(deps) {
    const d = deps as { bus?: Bus };
    if (!bus && d.bus) bus = d.bus;
    return [];
  },
};

/** tasks.ts ask(): kinds a test-orders task may not raise (no setup form, no real payment, no bank approval). */
export function testOrdersAskRefusal(task: unknown, kind: string): string | null {
  if (!isTestOrders(task) || !['setup', 'payment', 'bank_approval'].includes(kind)) return null;
  return 'Not in a test-orders run: nothing real is paid, so there is no setup form, no card hand-off and no bank approval. Use the fake test identity and {{testcard:visa}}; if the app needs more, report it and finish.';
}

/** tests */
export function _resetTestOrders() { routes.clear(); bus = null; testReader = null; unlocks.clear(); liveChecked.clear(); keyCache = null; }
