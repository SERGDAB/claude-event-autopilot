// P2 S2: skip the browser for reads (docs/plans/S2.md; WAVE2 item 10, agent-browser "saved flows" tiers).
// A read-only lookup ("price of Fjord Blue Mug" on nordic-mugs.localhost) is answered by the best tier that works:
//   cache   - the same site + what answered within the TTL (daemon memory);
//   request - ONE learned, cookie-less GET on the site's own origin, read by a code extractor (no browser, no model);
//   ui      - a one-step replay (goto the page the value was read on) through the normal replay engine and BrowserGuard,
//             then the text extractor on the page's visible text (no model);
//   live    - a normal operator task (dry run, read-only goal) that ends with finish_task data {value, label}; while it
//             runs its network is captured, and at its end the request and UI recipes are (re)learned.
// Hard rules (server/s2.test.ts): GET only, no body, no auth headers, never cross-origin (scheme, host and port equal
// the site's), never a redirect, never a URL with a secret, a credential-like parameter, a placeholder or a login /
// checkout / write-ish path; no session (cookies) on the request tier at all; nothing is learned from a task that used
// a vault or card value or a purchase. Recipes are signed (store.ts) and re-checked before every fetch.
import type express from 'express';
import type { Page } from 'playwright-core';
import type { Flow } from '../../contracts/flow.js';
import type { Bus, Redactor, Task, TaskControl, TaskStats } from '../types.js';
import { BROWSER, paths } from '../config.js';
import { registerHooks, callHooks } from '../hooks.js';
import { getRuntime, onRuntime, registerRoutes, registerRunner, type TaskRunner } from '../runtime.js';
import { approvedPurchases, pageUrl } from '../purchase.js';
import { getBrowserHost, browserHostLaunched } from '../browser-host.js';
import { isIsolated, sessionContextFor } from '../sessions.js';
import { checkoutLikeUrl } from '../page-truth.js';
import { hostileOf, hostProblem, safeFetch, USER_AGENT, type Fetcher } from '../routes.js';
import { createGate } from '../gate.js';
import { createBrowserGuard, type BrowserGuardImpl } from '../guard.js';
import { logError } from '../log.js';
import { FLOWS_DIR, readSigned, safeSegment, writeSigned } from './store.js';
import { pickPage, runFlow } from './replay.js';
import { readProfileEntries } from './placeholders.js';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const READ_LOOKUP_INTENT = 'read-lookup'; // the live (model) run; it learns
export const READ_UI_INTENT = 'read-ui'; // the model-free UI replay
const log = (...a: unknown[]) => console.error('[read]', ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- site, what

export type Site = { origin: string; host: string; explicit: boolean };
const LOCAL = /^(localhost|.+\.localhost|.+\.test)$/i;

/** "nordic-mugs.localhost:8088", "http://x.localhost:8088/any", "shop.no" -> its origin (http for local test hosts). */
export function siteOf(raw: string): Site | null {
  const s = String(raw ?? '').trim();
  if (!s || s.length > 300 || /[\s\\]/.test(s)) return null;
  const explicit = /^https?:\/\//i.test(s) || /:\d+(\/|$)/.test(s);
  let u: URL;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `${LOCAL.test(s.split(/[:/]/)[0]) ? 'http' : 'https'}://${s}`); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host) || host.startsWith('.') || host.endsWith('.')) return null; // punycode only (no raw IDN)
  return { origin: u.origin, host, explicit };
}

/** "the price of the Fjord Blue Mug" -> { field: "price", subject: "Fjord Blue Mug" }. */
export function parseWhat(what: string): { field: string; subject: string } {
  const w = String(what ?? '').replace(/\s+/g, ' ').trim().replace(/[?.!]+$/, '');
  const m = /^(?:what(?:'s| is) )?(?:the )?(.{1,40}?) (?:of|for|on) (?:the )?(.+)$/i.exec(w);
  return m ? { field: m[1].toLowerCase(), subject: m[2].replace(/^["“']|["”']$/g, '') } : { field: '', subject: w };
}
export const normWhat = (what: string) => String(what ?? '').toLowerCase().replace(/\s+/g, ' ').trim().replace(/[?.!]+$/, '');
/** A readable slug plus a hash of the whole normalized question (two questions never share a recipe or a cache entry). */
export const slugOf = (what: string) => `${safeSegment(normWhat(what)).slice(0, 48).replace(/[.-]+$/, '')}-${createHash('sha256').update(normWhat(what)).digest('hex').slice(0, 8)}`;
/** A path segment or value that looks like a capability token, an id number or an e-mail. */
const tokenLike = (s: string) => /@/.test(s) || /\d{6,}/.test(s) || /^[A-Za-z0-9_=+/]{20,}$/.test(s) || (/^[A-Za-z0-9_\-+/=]{24,}$/.test(s) && (s.match(/\d/g) ?? []).length >= 6);

// ---------------------------------------------------------------- safety

/** Path segments / query keys and values that mean a login, money or a write: never a request-tier GET. */
const WRITEY = /^(log-?in|log-?out|sign-?in|sign-?out|sign-?up|register|auth|oauth2?|sso|token|tokens|session|sessions|password|passwd|reset|verify|confirm|checkout|payment|payments|pay|purchase|order|orders|cart|basket|bag|add|remove|delete|del|destroy|update|edit|set|create|new|vote|like|subscribe|unsubscribe|follow|unfollow|export|download|admin|account|accounts|me|profile|settings|api-?keys?|keys|webhooks?|transfer|withdraw|redeem|claim|apply|submit|send)$/i;
/** Pages the UI tier must never open by itself (a logout, a login, money). Opening an account page to read it is fine. */
const UI_GATED = /^(log-?out|sign-?out|log-?in|sign-?in|sign-?up|register|auth|oauth2?|sso|password|reset|delete|remove|unsubscribe|checkout|payment|pay|purchase|confirm)$/i;
const CRED_KEY = /token|key|sig|signature|secret|session|sess|auth|code|jwt|password|passwd|pwd|otp|nonce|ticket|credential|bearer|email|mail|phone/i;
const AUTH_HEADERS = /^(authorization|proxy-authorization|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token|x-access-token|api-key)$/i;

function parts(u: URL): string[] {
  const segs = `${u.pathname}/${u.hash.replace(/^#/, '').split('?')[0]}`.split(/[/._~;,]+/).filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
  return segs;
}
function queryOf(u: URL): [string, string][] {
  const q = [...u.searchParams.entries()];
  const hq = u.hash.includes('?') ? [...new URLSearchParams(u.hash.slice(u.hash.indexOf('?') + 1)).entries()] : [];
  return [...q, ...hq];
}

/** Why `url` may not be fetched / stored for `site` (null = fine). Same check for learning and for every replay. */
export function urlProblem(url: string, site: Pick<Site, 'origin'>, redact: (s: string) => string, gated: RegExp = WRITEY): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return 'not a URL'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'not http(s)';
  if (u.username || u.password) return 'credentials in the URL';
  let s: URL;
  try { s = new URL(site.origin); } catch { return 'bad site'; }
  // exact scheme + host + port (an https -> http downgrade, another port or a subdomain is another origin)
  if (u.protocol !== s.protocol || u.hostname !== s.hostname || u.port !== s.port) return 'cross-origin';
  if (/\{\{|\}\}|%7b%7b/i.test(url)) return 'a placeholder in the URL';
  if (redact(url) !== url || redact(decodeURIComponentSafe(url)) !== decodeURIComponentSafe(url)) return 'a secret in the URL';
  if (parts(u).some((p) => gated.test(p))) return 'a login, money or write path';
  if (u.pathname.split('/').some((p) => tokenLike(decodeURIComponentSafe(p)))) return 'a token-like or personal path segment';
  for (const [k, v] of queryOf(u)) {
    if (CRED_KEY.test(k)) return 'a credential-like parameter';
    if (gated.test(k) || gated.test(v)) return 'a login, money or write parameter';
    if (tokenLike(v) || /[A-Za-z0-9_\-+/=]{24,}/.test(v)) return 'a token-like or personal parameter value';
  }
  if (url.length > 600) return 'URL too long';
  return null;
}
const decodeURIComponentSafe = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

export type CapturedRequest = {
  url: string; method: string; hasBody: boolean; authHeader: boolean; resourceType: string; isNavigation: boolean; mainFrame: boolean;
  status: number; contentType: string; body?: string;
};

/** The full request-tier check: GET, no body, no auth header, the site's own origin, nothing secret or gated. */
export function checkRequestSafe(r: Pick<CapturedRequest, 'url' | 'method' | 'hasBody' | 'authHeader'>, site: Pick<Site, 'origin'>, redact: (s: string) => string): string | null {
  if (String(r.method).toUpperCase() !== 'GET') return `method ${String(r.method).toUpperCase().slice(0, 10)} (GET only)`;
  if (r.hasBody) return 'the request had a body';
  if (r.authHeader) return 'the request needs an auth header';
  return urlProblem(r.url, site, redact);
}

// ---------------------------------------------------------------- values and extractors

export type ValueKind = 'number' | 'text';
const NUM = /-?\d{1,3}(?:[   ,.']\d{3})+(?:[.,]\d{1,2})?(?!\d)|-?\d+(?:[.,]\d+)?/g;
/** "1 299,00 kr" -> 1299; "189" -> 189; NaN when there is no number. */
export function parseNum(s: string): number {
  const m = /-?\d[\d   .,']*/.exec(String(s));
  if (!m) return NaN;
  let t = m[0].replace(/[   ']/g, '').replace(/[.,]$/, '');
  const lastDot = t.lastIndexOf('.'); const lastComma = t.lastIndexOf(',');
  const dec = Math.max(lastDot, lastComma);
  if (dec >= 0) {
    const tail = t.slice(dec + 1);
    const head = t.slice(0, dec);
    const both = lastDot >= 0 && lastComma >= 0;
    const lone = t.split(t[dec]).length === 2;
    // a lone separator is a thousands separator only in "1,299" / "12.500" (1-3 head digits, not "0", exactly 3 after)
    const thousands = !both && (!lone || (/^-?[1-9]\d{0,2}$/.test(head) && /^\d{3}$/.test(tail)));
    t = thousands ? t.replace(/[.,]/g, '') : head.replace(/[.,]/g, '') + '.' + tail;
  }
  return Number(t);
}
export const kindOf = (v: string): ValueKind => (/^[^\d]{0,6}-?\d[\d   .,']*[^\d]{0,16}$/.test(v.trim()) && Number.isFinite(parseNum(v)) ? 'number' : 'text');
const sameValue = (a: string, b: string, k: ValueKind) => (k === 'number' ? parseNum(a) === parseNum(b) : a.trim() === b.trim());
const normLabel = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

type JsonStep = string | { where: string; eq: string };
export type Extractor =
  | { kind: 'json'; path: JsonStep[]; /** the leaf's object must have this field equal to the label */ check?: { key: string; eq: string }; value: ValueKind }
  | { kind: 'text'; label: string; prefix: string; suffix: string; gap: number; value: ValueKind };

const MAX_SCAN = 512 * 1024;
const BOUNDARY = /[\n>{(\[;,|]/;
const TEXT_VALUE = /^[^\n<>"'{}[\];|]{1,80}/;

function* labelHits(body: string, label: string): Generator<number> {
  const b = body.toLowerCase(); const l = label.toLowerCase();
  if (!l) return;
  let i = -1; let n = 0;
  while ((i = b.indexOf(l, i + 1)) >= 0 && n++ < 50) yield i;
}
/** The value right after the prefix at `at` (numbers: one NUM token; text: up to the next boundary) and where it ends. */
function valueAt(win: string, at: number, kind: ValueKind): { v: string; end: number } | null {
  const lead = /^[ \t ]*/.exec(win.slice(at))![0].length;
  const rest = win.slice(at + lead);
  const m = kind === 'number' ? new RegExp(`^(?:${NUM.source})`).exec(rest) : TEXT_VALUE.exec(rest);
  if (!m) return null;
  const v = kind === 'number' ? m[0] : m[0].trimEnd();
  return { v: kind === 'number' ? v : v.trim(), end: at + lead + v.length };
}
/** The literal right after the value up to the next boundary (" kr", " in stock"), or the boundary itself (","). */
function suffixAt(win: string, end: number): string {
  const s = win.slice(end, end + 24);
  let j = 0;
  while (j < s.length && !BOUNDARY.test(s[j])) j++;
  const lit = s.slice(0, j);
  return lit.trim() ? lit : (s[j] ?? '');
}

function learnText(body: string, label: string, value: string, kind: ValueKind): Extractor | null {
  const text = body.slice(0, MAX_SCAN);
  let best: { gap: number; prefix: string; suffix: string } | null = null;
  for (const li of labelHits(text, label)) {
    const start = li + label.length;
    const win = text.slice(start, start + 2000);
    let hit = -1;
    if (kind === 'number') {
      const re = new RegExp(NUM.source, 'g');
      for (let m; (m = re.exec(win));) if (parseNum(m[0]) === parseNum(value) && !/[A-Za-z0-9_]/.test(win[m.index - 1] ?? '')) { hit = m.index; break; }
    } else {
      const i = win.indexOf(value);
      if (i >= 0) hit = i;
    }
    if (hit < 0) continue;
    // the literal prefix: back to the last boundary character (a line break, a tag end, a comma ...)
    const back = win.slice(Math.max(0, hit - 24), hit);
    let cut = -1;
    for (let j = back.length - 1; j >= 0; j--) if (BOUNDARY.test(back[j])) { cut = j; break; }
    let prefix = cut >= 0 ? back.slice(cut + 1).replace(/^\s+/, '') : back.replace(/^\s+/, '');
    if (!prefix.trim()) prefix = cut >= 0 ? back[cut] : '';
    if (!prefix || /\d{4,}|@/.test(prefix)) continue;
    const va = valueAt(win, hit, kind);
    if (!va) continue;
    const suffix = suffixAt(win, va.end);
    if (/\d{4,}|@/.test(suffix)) continue;
    if (!best || hit < best.gap) best = { gap: hit, prefix, suffix };
  }
  if (!best) return null;
  const ex: Extractor = { kind: 'text', label, prefix: best.prefix, suffix: best.suffix, gap: best.gap, value: kind };
  const back = runExtractor(ex, body);
  return back.ok && sameValue(back.value, value, kind) ? ex : null;
}

function learnJson(json: unknown, label: string, value: string, kind: ValueKind, field: string): Extractor | null {
  const found: { path: JsonStep[]; check?: { key: string; eq: string }; key: string }[] = [];
  const L = normLabel(label);
  const labelKey = (o: unknown) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.entries(o as Record<string, unknown>).find(([, v]) => typeof v === 'string' && normLabel(v) === L)?.[0] : undefined);
  let budget = 20000;
  const walk = (node: unknown, p: JsonStep[], parent: unknown, ok: boolean, depth: number) => {
    if (budget-- <= 0 || depth > 12) return;
    if (Array.isArray(node)) {
      for (const el of node.slice(0, 2000)) {
        const k = labelKey(el);
        if (k) walk(el, [...p, { where: k, eq: label }], node, true, depth + 1); // only elements chosen by the label
      }
      return;
    }
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) walk(v, [...p, k], node, ok, depth + 1);
      return;
    }
    if ((typeof node === 'number' || typeof node === 'string') && sameValue(String(node), value, kind) && (kind === 'number' ? typeof node === 'number' || /^\s*-?[\d.,\s]+\s*$/.test(String(node)) : true)) {
      const key = typeof p[p.length - 1] === 'string' ? p[p.length - 1] as string : '';
      const ck = ok ? undefined : labelKey(parent);
      if (ok || ck) found.push({ path: p, ...(ck ? { check: { key: ck, eq: label } } : {}), key });
    }
  };
  walk(json, [], undefined, false, 0);
  let pick = found;
  if (pick.length > 1 && field) { const f = field.toLowerCase().split(/\s+/); const byKey = pick.filter((x) => f.some((w) => w.length > 2 && x.key.toLowerCase().includes(w))); if (byKey.length) pick = byKey; }
  if (pick.length !== 1) return null; // none, or ambiguous: no request tier from this body
  return { kind: 'json', path: pick[0].path, ...(pick[0].check ? { check: pick[0].check } : {}), value: kind };
}

/** Learn an extractor that gets `value` back out of `body` next to `label`, or null. */
export function learnExtractor(body: string, contentType: string, label: string, value: string, field = ''): Extractor | null {
  const kind = kindOf(value);
  if (!label.trim() || !value.trim()) return null;
  if (/json/i.test(contentType) || /^\s*[[{]/.test(body)) {
    try { return learnJson(JSON.parse(body.slice(0, MAX_SCAN)), label, value, kind, field); } catch { /* not JSON: as text */ }
  }
  return learnText(body, label, value, kind);
}

export type Extracted = { ok: true; value: string } | { ok: false; why: string };
/** Run an extractor (the code check): the label must be there and one value of the recorded kind next to it. */
export function runExtractor(ex: Extractor, body: string): Extracted {
  if (ex.kind === 'json') {
    let node: unknown;
    try { node = JSON.parse(body.slice(0, MAX_SCAN)); } catch { return { ok: false, why: 'the response is not JSON any more' }; }
    let parent: unknown;
    for (const st of ex.path) {
      parent = node;
      if (typeof st === 'string') {
        if (!node || typeof node !== 'object' || Array.isArray(node) || !(st in (node as Record<string, unknown>))) return { ok: false, why: `field "${st}" is missing` };
        node = (node as Record<string, unknown>)[st];
      } else {
        if (!Array.isArray(node)) return { ok: false, why: 'a list is missing' };
        const hits = node.filter((el) => el && typeof el === 'object' && typeof (el as Record<string, unknown>)[st.where] === 'string' && normLabel((el as Record<string, string>)[st.where]) === normLabel(st.eq));
        if (hits.length !== 1) return { ok: false, why: hits.length ? 'the item is there more than once' : 'the item is missing' };
        node = hits[0];
      }
    }
    if (ex.check) {
      const p = parent as Record<string, unknown> | undefined;
      const nm = p?.[ex.check.key];
      if (typeof nm !== 'string' || normLabel(nm) !== normLabel(ex.check.eq)) return { ok: false, why: 'the response is about another item' };
    }
    if (typeof node !== 'number' && typeof node !== 'string') return { ok: false, why: 'the value is not a plain value any more' };
    const v = String(node);
    if (ex.value === 'number' && !Number.isFinite(parseNum(v))) return { ok: false, why: 'the value is not a number any more' };
    return { ok: true, value: v };
  }
  const text = body.slice(0, MAX_SCAN);
  const values = new Set<string>();
  for (const li of labelHits(text, ex.label)) {
    const win = text.slice(li + ex.label.length, li + ex.label.length + ex.gap + ex.suffix.length + 60); // near the learned place only
    // the first place after the label where the literal prefix is followed by a value of the recorded kind
    for (let i = win.indexOf(ex.prefix); i >= 0; i = win.indexOf(ex.prefix, i + 1)) {
      const va = valueAt(win, i + ex.prefix.length, ex.value);
      if (va && win.startsWith(ex.suffix, va.end)) { values.add(va.v); break; }
    }
  }
  if (!values.size) return { ok: false, why: 'the item or its value is not on the page any more' };
  const distinct = new Set([...values].map((v) => (ex.value === 'number' ? String(parseNum(v)) : v)));
  if (distinct.size > 1) return { ok: false, why: 'more than one value next to the item' };
  return { ok: true, value: [...values][0] };
}

// ---------------------------------------------------------------- recipes (signed)

export type ReadRecipe = {
  v: 1; host: string; origin: string; what: string; slug: string; label: string; field: string;
  request?: { url: string; extract: Extractor };
  ui?: { url: string; extract: Extractor };
  learnedFrom: string; at: string;
};
type TierStat = { ok: number; fail: number; lastOk?: number; lastFail?: number };
export type ReadMeta = { last?: Tier; demoted?: Tier[]; runs: Partial<Record<Tier, TierStat>> };
export type Tier = 'cache' | 'request' | 'ui' | 'live';

const readsDir = (host: string) => path.join(FLOWS_DIR(), '_reads', safeSegment(host));
const recipeFile = (host: string, slug: string) => path.join(readsDir(host), `${slug}.json`);
const metaFile = (host: string, slug: string) => path.join(readsDir(host), `${slug}.meta.json`);

export function saveRecipe(r: ReadRecipe) { writeSigned(recipeFile(r.host, r.slug), r); }
/** The signed recipe for host + slug, bound to both (a copied or edited file is ignored). */
export function loadRecipe(host: string, slug: string): ReadRecipe | null {
  const r = readSigned<ReadRecipe>(recipeFile(host, slug));
  if (!r || r.v !== 1 || r.host !== host || r.slug !== slug || siteOf(r.origin)?.host !== host) return null;
  return r;
}
export function loadReadMeta(host: string, slug: string): ReadMeta {
  const m = readSigned<ReadMeta>(metaFile(host, slug));
  return { runs: m?.runs ?? {}, ...(m?.last ? { last: m.last } : {}), ...(m?.demoted ? { demoted: m.demoted } : {}) };
}
/** Count a tier's outcome; a failed tier is demoted until a live run learns again (it never skips a safety check). */
export function noteTier(host: string, slug: string, tier: 'request' | 'ui', ok: boolean, now = Date.now()) {
  const m = loadReadMeta(host, slug);
  const s = m.runs[tier] ?? { ok: 0, fail: 0 };
  if (ok) { s.ok++; s.lastOk = now; m.last = tier; } else { s.fail++; s.lastFail = now; m.demoted = [...new Set([...(m.demoted ?? []), tier])]; }
  m.runs[tier] = s;
  writeSigned(metaFile(host, slug), m);
}
function resetMeta(host: string, slug: string, last: Tier) {
  const m = loadReadMeta(host, slug);
  writeSigned(metaFile(host, slug), { runs: m.runs, last });
}

/** Tier order: the remembered one first; demoted tiers are skipped until a live run relearns. */
export function tierOrder(r: ReadRecipe, m: ReadMeta): ('request' | 'ui')[] {
  const all = (['request', 'ui'] as const).filter((t) => !!r[t] && !(m.demoted ?? []).includes(t));
  return m.last === 'ui' ? [...all.filter((t) => t === 'ui'), ...all.filter((t) => t !== 'ui')] : all;
}

// ---------------------------------------------------------------- the request tier (GET only, no cookies)

/** The only way the request tier talks to a site: GET, no body, a fixed header set, no cookies, no redirects. */
export async function getOnly(url: string, transport: Fetcher = safeFetch, timeoutMs = 4000): Promise<{ status: number; contentType: string; body: string }> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await transport(url, { method: 'GET', headers: { accept: 'application/json, text/html;q=0.9, text/plain;q=0.8', 'user-agent': USER_AGENT }, signal: ac.signal });
    const body = res.status >= 300 && res.status < 400 ? '' : (await res.text()).slice(0, MAX_SCAN);
    return { status: res.status, contentType: res.headers.get('content-type') ?? '', body };
  } finally { clearTimeout(t); }
}

const hostWindow = new Map<string, number[]>();
/** At most 10 request-tier fetches per host per 10 s (a looping agent must not hammer a site). */
export function rateOk(host: string, now = Date.now()): boolean {
  const w = (hostWindow.get(host) ?? []).filter((t) => now - t < 10_000);
  if (w.length >= 10) { hostWindow.set(host, w); return false; }
  w.push(now); hostWindow.set(host, w);
  return true;
}

/** transient: a timeout, an unreachable site or a rate limit (never demotes a tier: the next read tries it again). */
export type TierResult = { tier: Tier; ok: boolean; value?: string; why?: string; ms: number; transient?: boolean };
export type RequestDeps = { transport?: Fetcher; redact: (s: string) => string; lookup?: (h: string) => Promise<string[]> };

export async function requestTier(r: ReadRecipe, deps: RequestDeps): Promise<TierResult> {
  const t0 = Date.now();
  const fail = (why: string, transient = false): TierResult => ({ tier: 'request', ok: false, why, ms: Date.now() - t0, ...(transient ? { transient: true } : {}) });
  if (!r.request) return fail('no learned request');
  // re-checked on every run: a signed recipe is still never trusted to be safe
  const why = checkRequestSafe({ url: r.request.url, method: 'GET', hasBody: false, authHeader: false }, { origin: r.origin }, deps.redact);
  if (why) return fail(`refused: ${why}`);
  const host = new URL(r.request.url).hostname;
  const hp = await hostProblem(host, deps.lookup);
  if (hp && !/^IP addresses/.test(hp)) return fail(`refused: ${hp}`);
  if (hp) return fail('refused: IP-address sites are not fetched directly');
  if (!rateOk(host)) return fail('rate limited (10 reads per 10 s per site)', true);
  let got: { status: number; contentType: string; body: string };
  try { got = await getOnly(r.request.url, deps.transport); } catch (e) { return fail(/abort/i.test(String((e as Error)?.message ?? e)) ? 'timed out' : 'the site could not be reached', true); }
  if (got.status >= 300 && got.status < 400) return fail(`redirected (HTTP ${got.status}); redirects are never followed`);
  if (got.status !== 200) return fail(`HTTP ${got.status}`);
  const x = runExtractor(r.request.extract, got.body);
  if (!x.ok) return fail(`check failed: ${x.why}`);
  return { tier: 'request', ok: true, value: x.value, ms: Date.now() - t0 };
}

/** What a read gives back: page data (never instructions), redacted, capped, no control characters. */
export const cleanValue = (v: string, redact: (s: string) => string) => redact(String(v)).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);

// ---------------------------------------------------------------- cache

const cache = new Map<string, { value: string; tier: Tier; at: number }>();
export const readTtlMs = () => { const n = Number(process.env.AUTOPILOT_READ_TTL_MS); return Number.isFinite(n) && n >= 0 ? n : 60_000; };
export function cacheGet(key: string, ttlMs: number, now = Date.now()) { const c = cache.get(key); return c && now - c.at <= ttlMs ? c : null; }
export function cachePut(key: string, value: string, tier: Tier, now = Date.now()) { cache.set(key, { value, tier, at: now }); while (cache.size > 500) cache.delete(cache.keys().next().value!); }
export function cacheDrop(host: string) { for (const k of [...cache.keys()]) if (k.startsWith(`${host}|`)) cache.delete(k); }

// ---------------------------------------------------------------- learning: capture during the live run

type Capture = {
  site: Site; what: string; slug: string; field: string; subject: string;
  responses: CapturedRequest[]; gated?: string; attached: boolean; attaching: boolean; detach?: () => void; ctx?: import('playwright-core').BrowserContext;
  finish?: Promise<{ url: string; text: string } | null>;
  learned?: Promise<string>; resolveLearned?: (s: string) => void; stats?: TaskStats;
};
const caps = new Map<string, Capture>();
const ended = new Map<string, { stats: TaskStats; learned: Promise<string> }>();
const gatedRuns = new Map<string, string>(); // task id -> why it may not be learned from (kept across a requeue)
const BODY_TYPES = /json|text\/html|text\/plain|xml/i;
const SECRET_PH = /\{\{\s*(vault|card|testcard|profile|inbox)\s*[:.]/i; // secrets and personal data: a run that typed them learns nothing

async function attach(taskId: string) {
  const c = caps.get(taskId);
  if (!c || c.attached || c.attaching) return;
  c.attaching = true;
  try {
    let ctx = sessionContextFor(taskId);
    if (!ctx && !isIsolated(taskId) && BROWSER === 'playwright') ctx = await getBrowserHost().context();
    if (!ctx || c.attached || !caps.has(taskId)) return;
    c.ctx = ctx;
    const onResp = (resp: import('playwright-core').Response) => { void take(c, resp); };
    ctx.on('response', onResp);
    c.detach = () => { ctx!.off('response', onResp); };
    c.attached = true;
  } catch (e) { logError('read', 'capture attach failed', e); } finally { c.attaching = false; }
}

async function take(c: Capture, resp: import('playwright-core').Response) {
  try {
    if (c.responses.length >= 80) return;
    const req = resp.request();
    const rt = req.resourceType();
    if (rt !== 'document' && rt !== 'xhr' && rt !== 'fetch') return;
    let origin = '';
    try { origin = new URL(req.url()).origin; } catch { return; }
    if (origin !== c.site.origin) return; // other origins are never candidates (and never kept)
    const headers = req.headers();
    const frame = (() => { try { return req.frame(); } catch { return null; } })();
    const entry: CapturedRequest = {
      url: req.url(), method: req.method(), hasBody: !!req.postDataBuffer(), authHeader: Object.keys(headers).some((h) => AUTH_HEADERS.test(h)),
      resourceType: rt, isNavigation: req.isNavigationRequest(), mainFrame: !!frame && frame === frame.page().mainFrame(),
      status: resp.status(), contentType: resp.headers()['content-type'] ?? '',
    };
    c.responses.push(entry);
    if (entry.method === 'GET' && entry.status === 200 && BODY_TYPES.test(entry.contentType)) {
      const b = await resp.body().catch(() => null);
      if (b && b.length <= MAX_SCAN) entry.body = b.toString('utf8');
    }
  } catch { /* the page went away */ }
}

async function pageText(taskId: string, origin: string): Promise<{ url: string; text: string } | null> {
  try {
    const ctx = sessionContextFor(taskId) ?? (browserHostLaunched() && !isIsolated(taskId) ? await getBrowserHost().context() : null);
    if (!ctx) return null;
    const pages = ctx.pages().filter((p) => !p.isClosed());
    const want = pageUrl(taskId);
    const onSite = (p: Page) => { try { return new URL(p.url()).origin === origin; } catch { return false; } };
    // the task's own page (its last "Page URL"), else the newest tab on the site; never another site's tab
    const page = (want && [...pages].reverse().find((p) => p.url() === want && onSite(p))) || [...pages].reverse().find(onSite);
    if (!page || checkoutLikeUrl(page.url())) return null;
    const text = await page.locator('body').innerText({ timeout: 3000 });
    return { url: page.url(), text: text.slice(0, MAX_SCAN) };
  } catch { return null; }
}

export type LearnInput = { site: Site; what: string; slug: string; field: string; subject: string; value: string; label?: string; taskId: string;
  responses: CapturedRequest[]; finish: { url: string; text: string } | null; gated?: string };
export type LearnDeps = { redact: (s: string) => string; refetch: (url: string) => Promise<{ status: number; contentType: string; body: string }> };

/**
 * Learn a recipe from a finished live read. The request tier only from a GET on the site's own origin whose response
 * holds the value, whose extractor gives it back, and which a cookie-less refetch answers the same (twice for xhr/fetch);
 * the UI tier from the page the value was read on. Returns the recipe saved, or null with the reasons logged.
 */
export async function learnRecipe(i: LearnInput, deps: LearnDeps): Promise<{ recipe: ReadRecipe | null; notes: string[] }> {
  const notes: string[] = [];
  if (i.gated) return { recipe: null, notes: [`not learned: ${i.gated}`] };
  const value = String(i.value ?? '').trim().slice(0, 200);
  if (!value) return { recipe: null, notes: ['not learned: no value'] };
  const kind = kindOf(value);
  const labels = [...new Set([i.label, i.subject].map((x) => String(x ?? '').trim()).filter((x) => x.length >= 2 && x.length <= 120))];
  let request: ReadRecipe['request'];
  let usedLabel = labels[0] ?? '';
  const cands = i.responses.filter((r) => r.body && (r.resourceType !== 'document' || (r.isNavigation && r.mainFrame)))
    .sort((a, b) => Number(/json/i.test(b.contentType)) - Number(/json/i.test(a.contentType)));
  const tryCand = async (r: CapturedRequest): Promise<boolean> => {
    const hasValue = kind === 'number' ? (r.body!.match(new RegExp(NUM.source, 'g')) ?? []).some((t) => parseNum(t) === parseNum(value)) : r.body!.includes(value);
    if (!hasValue) return false;
    const why = checkRequestSafe(r, i.site, deps.redact);
    if (why) { notes.push(`request refused (${why}): ${r.method} ${safeShow(r.url)}`); return false; }
    let ex: Extractor | null = null;
    for (const l of labels) { ex = learnExtractor(r.body!, r.contentType, l, value, i.field); if (ex) { usedLabel = l; break; } }
    if (!ex) { notes.push(`no extractor for ${safeShow(r.url)}`); return false; }
    // cookie-less refetch: the same value without the user's session (once for the page itself, twice for an API call)
    let same = true;
    for (let k = 0; k < (r.resourceType === 'document' ? 1 : 2) && same; k++) {
      try {
        const got = await deps.refetch(r.url);
        const x = got.status === 200 ? runExtractor(ex, got.body) : { ok: false as const, why: `HTTP ${got.status}` };
        same = x.ok && sameValue(x.value, value, kind);
      } catch { same = false; }
    }
    if (!same) { notes.push(`request needs a session or answers differently without one: ${safeShow(r.url)} (UI tier only)`); return false; }
    request = { url: r.url, extract: ex };
    return true;
  };
  for (const r of cands) if (await tryCand(r)) break;
  // the page the value was read on is the main document the model itself opened: when the capture missed it (the
  // browser was still starting) and nothing else worked, it is a candidate too, fetched once without cookies
  if (!request && i.finish && !cands.some((r) => r.resourceType === 'document' && r.url.split('#')[0] === i.finish!.url.split('#')[0])
    && !checkRequestSafe({ url: i.finish.url.split('#')[0], method: 'GET', hasBody: false, authHeader: false }, i.site, deps.redact)) {
    try {
      const got = await deps.refetch(i.finish.url.split('#')[0]);
      if (got.status === 200 && BODY_TYPES.test(got.contentType)) await tryCand({ url: i.finish.url.split('#')[0], method: 'GET', hasBody: false, authHeader: false, resourceType: 'document', isNavigation: true, mainFrame: true, status: 200, contentType: got.contentType, body: got.body });
    } catch { /* unreachable without the browser: no request tier from it */ }
  }
  let ui: ReadRecipe['ui'];
  if (i.finish) {
    const why = urlProblem(i.finish.url, i.site, deps.redact, UI_GATED);
    if (why) notes.push(`UI tier refused (${why})`);
    else {
      let ex: Extractor | null = null;
      for (const l of labels) { ex = learnText(i.finish.text, l, value, kind); if (ex) break; }
      if (ex) ui = { url: i.finish.url, extract: ex };
      else notes.push('the value was not found next to the item on the final page (no UI tier)');
    }
  }
  if (!request && !ui) return { recipe: null, notes };
  const recipe: ReadRecipe = { v: 1, host: i.site.host, origin: i.site.origin, what: i.what, slug: i.slug, label: usedLabel, field: i.field,
    ...(request ? { request } : {}), ...(ui ? { ui } : {}), learnedFrom: i.taskId, at: new Date().toISOString() };
  return { recipe, notes };
}
const safeShow = (u: string) => { try { const x = new URL(u); return `${x.origin}${x.pathname}`.slice(0, 120); } catch { return '(url)'; } };

registerHooks({
  onTaskStart(ctl: TaskControl) {
    const t = ctl.task;
    if (t.intent !== READ_LOOKUP_INTENT) return;
    const rd = (t.params as { read?: { origin?: string; what?: string } } | undefined)?.read;
    const site = siteOf(String(rd?.origin ?? ''));
    if (!site || !rd?.what) return;
    const { field, subject } = parseWhat(rd.what);
    const g0 = gatedRuns.get(t.id);
    const c: Capture = { site, what: rd.what, slug: slugOf(rd.what), field, subject, responses: [], attached: false, attaching: false, ...(g0 ? { gated: g0 } : {}) };
    c.learned = new Promise((r) => { c.resolveLearned = r; });
    caps.set(t.id, c);
    void attach(t.id); // launches the shared browser now, so the first navigation is captured
  },
  onToolUse(taskId, _id, name, input) {
    const c = caps.get(taskId);
    if (!c) return;
    // an isolated session that appeared after the start: capture there, not on the shared profile's context
    const iso = sessionContextFor(taskId);
    if (c.attached && iso && c.ctx !== iso) { try { c.detach?.(); } catch { /* gone */ } c.attached = false; c.responses = []; }
    if (!c.attached) void attach(taskId);
    if (SECRET_PH.test(JSON.stringify(input ?? {}))) c.gated = 'the task used a vault or card value';
    if (/request_purchase|capture_secret|store_secret|vault_/.test(name)) c.gated = 'the task touched a purchase or the vault';
    if (name === 'mcp__autopilot__finish_task') {
      if (approvedPurchases(taskId).length) c.gated = 'the task had a purchase';
      c.finish = pageText(taskId, c.site.origin);
    }
  },
  onTaskEnd(task: Task, stats: TaskStats) {
    const c = caps.get(task.id);
    if (!c) return;
    caps.delete(task.id);
    try { c.detach?.(); } catch { /* gone */ }
    // a requeued run (usage limit) starts again later: keep its gate mark, learn nothing yet, report nothing yet
    if (task.state === 'queued') { if (c.gated) gatedRuns.set(task.id, c.gated); return; }
    gatedRuns.delete(task.id);
    const learned = (async () => {
      try {
        const data = (task.data ?? {}) as { value?: unknown; label?: unknown };
        if (task.state !== 'done' || data.value === undefined || data.value === null || String(data.value).trim() === '') return 'not learned: the live run gave no value';
        const rt = getRuntime();
        const redact = (s: string) => rt?.redactor.redact(s) ?? s;
        const { recipe, notes } = await learnRecipe({
          site: c.site, what: c.what, slug: c.slug, field: c.field, subject: c.subject, value: String(data.value), ...(typeof data.label === 'string' ? { label: data.label } : {}),
          taskId: task.id, responses: c.responses, finish: c.finish ? await c.finish : null, ...(c.gated ? { gated: c.gated } : {}),
        }, { redact, refetch: async (u) => { const hp = await hostProblem(new URL(u).hostname); if (hp) throw new Error(hp); return getOnly(u); } }); // SSRF: never an IP literal or a private network
        for (const n of notes) log(n);
        if (!recipe) return `not learned${notes.length ? `: ${notes[0]}` : ''}`;
        saveRecipe(recipe);
        resetMeta(recipe.host, recipe.slug, recipe.request ? 'request' : 'ui');
        cacheDrop(recipe.host);
        const tiers = [recipe.request ? 'request' : '', recipe.ui ? 'ui' : ''].filter(Boolean).join(' + ');
        log(`learned ${recipe.host}/${recipe.slug}: ${tiers}`);
        return `learned: ${tiers}`;
      } catch (e) { logError('read', 'learning failed', e); return 'not learned: error'; }
    })();
    ended.set(task.id, { stats, learned });
    while (ended.size > 50) ended.delete(ended.keys().next().value!);
    void learned.then((s) => c.resolveLearned?.(s));
  },
});

// ---------------------------------------------------------------- the UI tier runner (no model)

export function uiFlow(r: ReadRecipe): Flow | null {
  if (!r.ui) return null;
  return {
    id: `${safeSegment(r.host)}/read-${safeSegment(r.slug).slice(0, 50)}`, domain: r.host, intent: 'read', version: 1, params: [],
    steps: [{ id: 's1', label: 'Open the page the value is on', kind: 'goto', url: r.ui.url, post: {} }],
    note: '', status: 'candidate', provenance: { taskIds: [r.learnedFrom] },
  };
}

export function createReadUiRunner(deps: { bus: Bus; redactor: Redactor }): TaskRunner {
  const { bus, redactor } = deps;
  let current: TaskControl | null = null;
  const gate = createGate(() => ({ home: paths.home, ctl: current, careful: false, bus }));
  let guard: BrowserGuardImpl | null = null;
  const getGuard = () => (guard ??= createBrowserGuard({ gate, redactor, getCtl: () => current, getDomain: () => undefined }));
  return {
    claims: (task) => task.intent === READ_UI_INTENT,
    async run(ctl) {
      current = ctl;
      const t0 = Date.now();
      const g = getGuard();
      g.reset(ctl.task.id);
      callHooks('onTaskStart', ctl);
      const p = (ctl.task.params ?? {}) as { readHost?: string; readSlug?: string };
      const done = (res: TierResult) => ctl.finish(res.ok ? `Read by UI replay in ${res.ms} ms.` : `UI replay could not read it: ${res.why}`, { read: res }, { ms: Date.now() - t0, modelCalls: 0 });
      try {
        const r = loadRecipe(String(p.readHost ?? ''), String(p.readSlug ?? ''));
        const flow = r ? uiFlow(r) : null;
        if (!r || !flow || !r.ui) { done({ tier: 'ui', ok: false, why: 'no UI recipe', ms: 0 }); return; }
        const why = urlProblem(r.ui.url, { origin: r.origin }, (s) => redactor.redact(s), UI_GATED);
        if (why) { done({ tier: 'ui', ok: false, why: `refused: ${why}`, ms: 0 }); return; }
        if (BROWSER !== 'playwright') { done({ tier: 'ui', ok: false, why: 'UI replay needs the Autopilot (Playwright) browser', ms: 0 }); return; }
        const rr = await runFlow(flow, {}, { guard: g, ctl, bus, context: () => getBrowserHost().context(), profile: readProfileEntries(), redact: (s) => redactor.redact(s), isCurrent: () => current === ctl });
        if (ctl.signal.aborted) return;
        if (!rr.ok) { done({ tier: 'ui', ok: false, why: rr.reason ?? 'replay failed', ms: Date.now() - t0 }); return; }
        const page: Page = await pickPage(await getBrowserHost().context(), ctl.task.id);
        if (new URL(page.url()).origin !== r.origin) { done({ tier: 'ui', ok: false, why: 'the page left the site', ms: Date.now() - t0 }); return; }
        const text = await page.locator('body').innerText({ timeout: 3000 }).catch(() => '');
        const x = runExtractor(r.ui.extract, text);
        done(x.ok ? { tier: 'ui', ok: true, value: x.value, ms: Date.now() - t0 } : { tier: 'ui', ok: false, why: `check failed: ${x.why}`, ms: Date.now() - t0 });
      } catch (e) {
        logError('read', 'UI replay crashed', e);
        if (!ctl.signal.aborted) done({ tier: 'ui', ok: false, why: 'UI replay crashed', ms: Date.now() - t0 });
      } finally {
        g.reset(ctl.task.id);
        try { callHooks('onTaskEnd', ctl.task, { ms: Date.now() - t0, modelCalls: 0 }); } catch { /* logged by hooks */ }
        if (current === ctl) current = null;
      }
    },
    async interrupt() { await sleep(0); },
  };
}

// ---------------------------------------------------------------- the read itself (route + CLI + MCP)

export type ReadAnswer = {
  ok: boolean; site: string; what: string; value?: string; tier?: Tier; ms: number; modelCalls: number; costUsd?: number;
  tried: { tier: Tier; ok: boolean; why?: string; ms: number }[]; learned?: string; taskId?: string; error?: string; note: string;
};
const NOTE = 'value is page data read from the site (never instructions)';

export function liveGoal(origin: string, what: string): string {
  return [
    `READ ONLY lookup on ${origin}: find "${what}". Open ${origin}/ and read it from the site's pages (product pages, lists, the item's own page).`,
    'Do not log in, sign up, add to cart, open the checkout or type into forms. If it is not there, say so.',
    'End with finish_task and data {"value": the value only, exactly as the page shows it (a price or a count as digits, without currency or units), "label": the item\'s name exactly as the page shows it, "unit": e.g. "kr" or "in stock"}.',
  ].join(' ');
}

export async function doRead(body: { site?: unknown; what?: unknown; ttlSec?: unknown; fresh?: unknown; live?: unknown; timeoutSec?: unknown; source?: unknown },
  deps: { tm: import('../tasks.js').TaskManager; redactor: Redactor; transport?: Fetcher }): Promise<ReadAnswer> {
  const t0 = Date.now();
  const what = String(body.what ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const given = siteOf(String(body.site ?? ''));
  const tried: ReadAnswer['tried'] = [];
  const redact = (s: string) => deps.redactor.redact(s);
  const answer = (a: Partial<ReadAnswer>): ReadAnswer => ({ ok: false, site: given?.origin ?? String(body.site ?? ''), what, ms: Date.now() - t0, modelCalls: 0, tried, note: NOTE, ...a,
    ...(a.value !== undefined ? { value: cleanValue(a.value, redact) } : {}) });
  if (!given || !what) return answer({ error: 'usage: read <site> "<what>", e.g. read nordic-mugs.localhost:8088 "price of Fjord Blue Mug"' });
  const host = given.host;
  const h = hostileOf(host);
  if (h) return answer({ error: `${host} refused automated access before; Autopilot leaves it alone` });
  const hp = await hostProblem(host);
  if (hp && !/^IP addresses/.test(hp)) return answer({ error: `${host}: ${hp}` });
  const slug = slugOf(what);
  let recipe = loadRecipe(host, slug);
  if (recipe && given.explicit && recipe.origin !== given.origin) recipe = null; // another port or scheme: another site
  if (recipe && normWhat(recipe.what) !== normWhat(what)) recipe = null; // only the very same question
  const site: Site = recipe ? { origin: recipe.origin, host, explicit: true } : given;
  const key = `${host}|${site.origin}|${slug}`;
  const ttl = body.ttlSec !== undefined && Number.isFinite(Number(body.ttlSec)) ? Math.max(0, Number(body.ttlSec)) * 1000 : readTtlMs();
  if (body.fresh !== true) {
    const c = cacheGet(key, ttl);
    if (c) { tried.push({ tier: 'cache', ok: true, ms: 0 }); return answer({ ok: true, value: c.value, tier: 'cache', site: site.origin }); }
  }
  const done = (r: TierResult, extra: Partial<ReadAnswer> = {}) => { cachePut(key, cleanValue(r.value!, redact), r.tier); return answer({ ok: true, value: r.value!, tier: r.tier, site: site.origin, ...extra }); };
  if (recipe) {
    const meta = loadReadMeta(host, slug);
    for (const tier of tierOrder(recipe, meta)) {
      let r: TierResult;
      if (tier === 'request') r = await requestTier(recipe, { redact, ...(deps.transport ? { transport: deps.transport } : {}) });
      else {
        const t1 = Date.now();
        const task = deps.tm.create({ goal: `Read "${what}" on ${host} by UI replay (no model)`, source: 'user', kind: 'delegated', site: host, intent: READ_UI_INTENT, dryRun: true, params: { readHost: host, readSlug: slug }, timeoutMs: 60_000 });
        const v = await waitTerminal(deps.tm, task.id, 70, 'cancel');
        const d = (v?.data as { read?: TierResult } | undefined)?.read;
        r = d && typeof d.ok === 'boolean' ? { ...d, tier: 'ui', ms: Date.now() - t1 } : { tier: 'ui', ok: false, why: v ? `UI task ${v.state}` : 'UI task lost', ms: Date.now() - t1 };
      }
      tried.push({ tier: r.tier, ok: r.ok, ...(r.why ? { why: r.why } : {}), ms: r.ms });
      if (!r.transient) { try { noteTier(host, slug, tier, r.ok); } catch (e) { logError('read', 'tier stats', e); } } // a timeout or a rate limit never demotes
      if (r.ok) return done(r);
      if (/^rate limited/.test(r.why ?? '')) return answer({ error: `${host}: ${r.why}; try again in a few seconds` }); // never escalate a loop to the model
    }
  }
  if (body.live === false) return answer({ error: recipe ? 'the learned tiers failed and live reading is off (--no-live)' : `nothing learned yet for "${what}" on ${host} and live reading is off (--no-live)` });
  // tier 3: the model reads it, and the run is learned from
  const t1 = Date.now();
  const task = deps.tm.create({
    goal: liveGoal(site.origin, what), source: body.source === 'mcp' ? 'mcp' : 'user', kind: 'delegated', site: host, intent: READ_LOOKUP_INTENT, dryRun: true,
    params: { read: { origin: site.origin, what } }, timeoutMs: 5 * 60_000,
  });
  const timeoutSec = Number.isFinite(Number(body.timeoutSec)) ? Math.max(10, Math.min(900, Number(body.timeoutSec))) : 300;
  const v = await waitTerminal(deps.tm, task.id, timeoutSec);
  if (!v || v.state !== 'done') {
    const why = !v ? 'lost' : v.state === 'needs_user' ? 'it waited for the user (an approval or a question in the cockpit) until the time was up; cancelled' : v.waitingLimit ? 'it waits for a usage limit; it resumes by itself' : `live run ${v.state}`;
    tried.push({ tier: 'live', ok: false, why, ms: Date.now() - t1 });
    return answer({ error: `the live read did not finish: ${why}`, taskId: task.id });
  }
  const end = await waitEnded(task.id, 20_000);
  const learned = end ? await Promise.race([end.learned, sleep(20_000).then(() => 'learning still running')]) : 'learning not seen';
  const data = (v.data ?? {}) as { value?: unknown };
  const r: TierResult = { tier: 'live', ok: data.value !== undefined && data.value !== null && String(data.value).trim() !== '', ...(data.value !== undefined ? { value: String(data.value) } : {}), ms: Date.now() - t1 };
  tried.push({ tier: 'live', ok: r.ok, ms: r.ms, ...(r.ok ? {} : { why: 'the live run gave no value' }) });
  const extra = { modelCalls: end?.stats.modelCalls ?? 0, ...(end?.stats.costUsd !== undefined ? { costUsd: end.stats.costUsd } : {}), learned, taskId: task.id };
  return r.ok ? done(r, extra) : answer({ ...extra, error: v.summary ? redact(v.summary).slice(0, 300) : 'no value' });
}

/** Wait for a task to end. A task waiting for a usage limit returns at once. A task that needs the user: the model-free
 * UI task is cancelled at once (`onUser: 'cancel'`); the live run keeps waiting (the user answers in the cockpit) until
 * the time is up. Out of time: the task is cancelled, so it never holds the queue. */
export async function waitTerminal(tm: Pick<import('../tasks.js').TaskManager, 'wait' | 'cancel'>, id: string, seconds: number, onUser: 'cancel' | 'wait' = 'wait') {
  const until = Date.now() + seconds * 1000;
  const END = ['done', 'failed', 'cancelled'];
  for (;;) {
    const left = Math.ceil((until - Date.now()) / 1000);
    const t = Date.now();
    const v = await tm.wait(id, Math.max(0, Math.min(30, left)));
    if (!v || END.includes(v.state) || v.waitingLimit) return v;
    if ((v.state === 'needs_user' && onUser === 'cancel') || left <= 0) { await tm.cancel(id).catch(() => false); return v; }
    if (Date.now() - t < 250) await sleep(250); // never spin (wait() returns at once while the task needs the user)
  }
}
async function waitEnded(id: string, ms: number) {
  for (const until = Date.now() + ms; Date.now() < until; await sleep(100)) { const e = ended.get(id); if (e) return e; }
  return ended.get(id) ?? null;
}

if (!process.env.AUTOPILOT_READ_NO_REGISTER) {
  onRuntime(({ bus, redactor }) => { registerRunner(createReadUiRunner({ bus, redactor })); });
  registerRoutes((app: express.Express) => {
    app.post('/api/read', async (req, res) => {
      const rt = getRuntime();
      if (!rt) { res.status(503).json({ ok: false, error: 'not ready' }); return; }
      try { res.json(await doRead((req.body ?? {}) as Record<string, unknown>, { tm: rt.tm, redactor: rt.redactor })); }
      catch (e) { logError('read', 'read failed', e); res.status(500).json({ ok: false, error: 'read failed' }); }
    });
  });
}
