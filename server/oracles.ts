// P2 I2: oracles in code. Free passive oracles on every browser action of every task and replay
// (0 model calls): uncaught page errors, console errors, same-site 4xx/5xx, raw i18n keys and undefined/NaN in visible
// text, controls covered by a fixed layer (and clicks a layer intercepted), plus the site's stored spec checks
// (AUTOPILOT_HOME/suites/<site>.checks.json, compiled once by `autopilot oracles compile`).
// Findings go to runs/<task>/oracles.jsonl; testing tasks get a fixed-wording note per new error finding. A replayable
// trace (runs/<task>/trace.jsonl; typed values only on local test hosts and never secrets) lets the CLI reproduce a
// finding from a clean start before it is filed (server/oracles-repro.ts).
// Hooked in by ONE line in server/evidence.ts (afterBrowserResult, marked P2 I2); listeners and task state are ours.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { BrowserContext, Page } from 'playwright-core';
import type { Redactor, TaskControl } from './types.js';
import { paths } from './config.js';
import { registerHooks } from './hooks.js';
import { readProfileEntries } from './learn/placeholders.js';
// daemon-only modules, loaded on first use (the CLI imports this file for its pure parts)
type Daemon = { ev: typeof import('./evidence.js'); walls: typeof import('./walls.js'); host: typeof import('./browser-host.js') };
let daemon: Promise<Daemon> | null = null;
const daemonMods = () => (daemon ??= Promise.all([import('./evidence.js'), import('./walls.js'), import('./browser-host.js')]).then(([ev, walls, host]) => ({ ev, walls, host })));

// ================================================================ types

export type OracleKind = 'pageerror' | 'console' | 'http' | 'i18n-key' | 'bad-value' | 'covered' | 'spec' | 'divergence';
export type Severity = 'error' | 'warn';
export type OracleFinding = {
  kind: OracleKind; severity: Severity;
  /** Stable signature: repeats dedupe on it and a repro must hit the same one. */
  sig: string;
  /** Our own words (templated); page text only inside `detail`, sanitised. */
  title: string;
  detail?: string;
  url?: string;
  /** The task's browser action count when it was seen (the trace step it follows). */
  seq: number;
  ts: number;
  /** spec checks: the check id and statement. */
  check?: string;
  statement?: string;
};
type Raw = Omit<OracleFinding, 'seq' | 'ts'>;

// ================================================================ pure helpers

/** Same rule as evidence.storableUrl (kept here: the CLI must not load the daemon's evidence module). */
export function storableUrl(u: string | undefined): string | undefined {
  if (!u) return undefined;
  try {
    const x = new URL(u);
    const hash = !x.hash ? '' : x.hash.length <= 40 && !/[=&]|token|code/i.test(x.hash) ? x.hash : '#…';
    return `${x.origin}${x.pathname}${x.search ? '?…' : ''}${hash}`;
  } catch { return u.replace(/[?#].*$/, '').slice(0, 200); }
}

const TEST_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|::1)$|\.localhost$|\.test$/i;
/** Local test hosts: the only place typed values are traced and findings are replayed. */
export const isTestHost = (host: string) => TEST_HOST.test(host);
export const hostOf = (u: string | undefined): string => { try { return new URL(u ?? '').hostname.toLowerCase(); } catch { return ''; } };
export const isTestUrl = (u: string | undefined) => isTestHost(hostOf(u));
const bare = (h: string) => h.replace(/^www\./, '');
/** Same site: equal hosts (www. ignored) or one is a subdomain of the other. */
export function sameSite(a: string | undefined, b: string | undefined): boolean {
  const x = bare(hostOf(a)), y = bare(hostOf(b));
  return !!x && !!y && (x === y || x.endsWith('.' + y) || y.endsWith('.' + x));
}

/** Page-derived text for notes and reports: no brackets, markup or newlines, short. */
export const sanitize = (s: string, max = 80) => {
  const t = String(s ?? '').replace(/[[\]{}<>`\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
};
const norm = (s: string, max = 120) => sanitize(s, 400).replace(/https?:\/\/[^\s'")]+/g, (u) => storableUrl(u) ?? u).replace(/\d+/g, '#').slice(0, max);
/** A URL path with id-like segments masked (/orders/FO-1001 -> /orders/:id). */
export function pathSig(u: string): string {
  try {
    const x = new URL(u);
    return x.pathname.split('/').map((p) => (/\d{2,}|^[A-Za-z0-9_-]{20,}$|@/.test(p) ? ':id' : p)).join('/');
  } catch { return '?'; }
}

// ---------- http
export type ResponseLite = { method: string; url: string; status: number; resourceType: string; pageUrl: string };
/** Severity of a response, or null when it is not a finding. */
export function classifyResponse(r: ResponseLite): Severity | null {
  if (!sameSite(r.url, r.pageUrl)) return null;
  let p = '';
  try { p = new URL(r.url).pathname; } catch { return null; }
  if (/\/favicon\.ico$/i.test(p)) return null;
  const s = r.status;
  if (s < 400 || s === 429 || s === 401 || s === 403) return null; // 401/403: not logged in is routine; 429: pacing
  if (s >= 500) return 'error';
  const write = !/^(GET|HEAD|OPTIONS)$/i.test(r.method);
  if (write) return s === 404 || s === 405 ? 'error' : null; // 400/409/422 on writes: validation answers are expected
  if (s === 404 || s === 410) return r.resourceType === 'document' ? 'warn' : 'error'; // a typed URL may be the tester's
  return 'warn';
}
export function httpFinding(r: ResponseLite): Raw | null {
  const sev = classifyResponse(r);
  if (!sev) return null;
  const m = r.method.toUpperCase();
  return { kind: 'http', severity: sev, sig: `http|${m}|${pathSig(r.url)}|${r.status}`, title: `${m} ${sanitize(pathSig(r.url), 80)} answered HTTP ${r.status}`, url: storableUrl(r.pageUrl) };
}

// ---------- console / page errors
const CONSOLE_IGNORE = /^Failed to load resource|ResizeObserver loop|^Script error\.?$|AbortError|The user aborted a request|\[HMR\]|\[vite\]|Download the React DevTools|was preloaded using link preload/i;
export function consoleFinding(msg: { text: string; sourceUrl?: string; pageUrl: string }): Raw | null {
  if (!msg.text || CONSOLE_IGNORE.test(msg.text)) return null;
  if (msg.sourceUrl && /^https?:/.test(msg.sourceUrl) && !sameSite(msg.sourceUrl, msg.pageUrl)) return null; // third-party script
  return { kind: 'console', severity: 'warn', sig: `console|${norm(msg.text)}`, title: 'the page logged an error', detail: sanitize(msg.text, 160), url: storableUrl(msg.pageUrl) };
}
export function pageErrorFinding(e: { message: string; stack?: string; pageUrl: string }): Raw | null {
  const first = String(e.message ?? '').split('\n')[0];
  if (!first || CONSOLE_IGNORE.test(first)) return null;
  const src = /(https?:\/\/[^\s)]+)/.exec(e.stack ?? '')?.[1];
  if (src && !sameSite(src, e.pageUrl)) return null;
  return { kind: 'pageerror', severity: 'error', sig: `pageerror|${norm(first)}`, title: 'an uncaught script error happened on the page', detail: sanitize(first, 160), url: storableUrl(e.pageUrl) };
}

// ---------- text: raw i18n keys, unrendered placeholders, undefined / NaN
export type ScanNode = { t: string; ctx: 'control' | 'text' };
const KEY = /^[a-z][a-zA-Z0-9_-]*(?:\.[a-zA-Z][a-zA-Z0-9_-]*)+$/;
const NOT_KEY_END = /^(com|net|org|io|no|se|dk|fi|de|uk|co|app|dev|ai|eu|localhost|html?|js|mjs|ts|tsx|jsx|json|css|png|jpe?g|gif|svg|webp|ico|pdf|md|txt|zip|xml|csv|php|aspx?)$/i;
const PLACEHOLDER = /\{\{\s*[\w.$-]+\s*\}\}|\$\{[\w.]+\}|%\([a-z_]+\)s|(?:^|\s)%[sd](?:\s|$)/;
export function isI18nKey(s: string): boolean {
  if (!KEY.test(s) || s.length > 80) return false;
  const segs = s.split('.');
  if (segs[0] === 'www' || NOT_KEY_END.test(segs[segs.length - 1])) return false;
  if (segs.some((x) => x.length < 2) || !segs.some((x) => x.length >= 3)) return false; // e.g., i.e., a.m.
  return true;
}
const BAD = /\bNaN\b|\bundefined\b|\[object Object\]|Invalid Date|\bInfinity\b|^null$/;
const MONEYISH = /\d|kr\b|NOK|\$|€|£|%|:\s*$/;
export function textFindings(nodes: ScanNode[], pageUrl: string): Raw[] {
  const out: Raw[] = [];
  const url = storableUrl(pageUrl);
  const keys = nodes.filter((n) => isI18nKey(n.t));
  const byPrefix = new Map<string, ScanNode[]>();
  for (const n of keys) { const p = n.t.split('.')[0]; byPrefix.set(p, [...(byPrefix.get(p) ?? []), n]); }
  for (const [p, ns] of byPrefix) {
    const uniq = [...new Set(ns.map((n) => n.t))];
    const sev: Severity = uniq.length >= 2 || ns.some((n) => n.ctx === 'control') ? 'error' : 'warn';
    out.push({ kind: 'i18n-key', severity: sev, sig: `i18n-key|${p}`, title: `raw translation keys are shown on the page (${uniq.length})`, detail: sanitize(uniq.slice(0, 6).join(', '), 160), url });
  }
  for (const n of nodes) {
    const m = PLACEHOLDER.exec(n.t);
    if (m) out.push({ kind: 'i18n-key', severity: 'error', sig: `i18n-key|placeholder|${norm(m[0], 40)}`, title: 'an unrendered template placeholder is shown on the page', detail: sanitize(n.t), url });
  }
  for (const n of nodes) {
    const m = BAD.exec(n.t);
    if (!m) continue;
    const whole = n.t.trim() === m[0];
    const rest = n.t.replace(m[0], '');
    if (!(whole && n.t.length <= 40) && !(n.t.length <= 60 && MONEYISH.test(rest)) && !(n.ctx === 'control' && n.t.length <= 60)) continue; // prose: not ours
    out.push({ kind: 'bad-value', severity: 'error', sig: `bad-value|${m[0]}|${norm(n.t, 60)}`, title: `"${m[0]}" is shown where a value should be`, detail: sanitize(n.t), url });
  }
  return dedupe(out);
}
const dedupe = (xs: Raw[]) => { const s = new Set<string>(); return xs.filter((x) => (s.has(x.sig) ? false : (s.add(x.sig), true))); };

// ---------- covered controls
export type ScanControl = { role: string; name: string; disabled: boolean; by?: string };
export function coveredFindings(controls: ScanControl[], pageUrl: string): Raw[] {
  const test = isTestUrl(pageUrl);
  const by = new Map<string, ScanControl[]>();
  for (const c of controls) if (c.by) by.set(c.by, [...(by.get(c.by) ?? []), c]);
  return [...by].map(([layer, cs]) => ({
    kind: 'covered' as const, severity: (test ? 'error' : 'warn') as Severity, sig: `covered|${layerKey(layer)}`,
    title: `${cs.length} control(s) sit under a fixed layer (${sanitize(layerKey(layer), 40)}) that no scrolling moves away`,
    detail: sanitize(cs.slice(0, 4).map((c) => `${c.role} "${c.name}"`).join(', '), 160), url: storableUrl(pageUrl),
  }));
}
/** "div#promo" / "div.promo" from a layer description or the HTML Playwright prints. */
export const layerKey = (s: string) => s.split(' ')[0].slice(0, 60);
/** Playwright's actionability error: `<div id="promo" class="promo">…</div> intercepts pointer events`. */
export function interceptFinding(text: string, element: string, pageUrl: string): Raw | null {
  // "<span id=x>…</span> from <div id="promo" …>…</div> subtree intercepts pointer events": the layer is the "from" one
  const m = /from (<([a-z][a-z0-9-]*)\b([^>]{0,400})>)[^\n]{0,400}?subtree intercepts pointer events/i.exec(text)
    ?? /(<([a-z][a-z0-9-]*)\b([^>]{0,400})>)[^\n]{0,200}?intercepts pointer events/i.exec(text);
  if (!m) return null;
  const id = /\bid="([^"]{1,40})"/.exec(m[3])?.[1];
  const cls = /\bclass="([^"\s]{1,40})/.exec(m[3])?.[1];
  const layer = `${m[2].toLowerCase()}${id ? `#${id}` : cls ? `.${cls}` : ''}`;
  return { kind: 'covered', severity: isTestUrl(pageUrl) ? 'error' : 'warn', sig: `covered|${layer}`, title: `a click was blocked: another element (${sanitize(layer, 40)}) lies on top of the target`, detail: sanitize(element), url: storableUrl(pageUrl) };
}

// ---------- money and numbers
/** The first number in a text, as shown by en/nb locales ("1 299,00 kr", "NOK 1,299.00", "−24,90 kr"). */
export function parseMoney(s: string | undefined): number | null {
  if (s === undefined || s === null) return null;
  const t = String(s).replace(/[   ]/g, ' ').replace(/[−–]/g, '-');
  const m = /\d+(?:[ '](?=\d{3}(?:\D|$))\d{3})*(?:[.,]\d+)*/.exec(t);
  if (!m) return null;
  const tok = m[0].replace(/[ ']/g, '');
  const lastC = tok.lastIndexOf(','), lastD = tok.lastIndexOf('.');
  const dec = Math.max(lastC, lastD);
  const sep = dec >= 0 ? tok[dec] : '';
  const both = lastC >= 0 && lastD >= 0;
  const once = sep ? tok.split(sep).length === 2 : false;
  let num: number;
  // the last separator is the decimal one when both kinds occur, or when it occurs once and is not followed by 3 digits
  if (dec >= 0 && (both || (once && tok.length - dec - 1 !== 3))) num = Number(tok.slice(0, dec).replace(/[.,]/g, '') + '.' + tok.slice(dec + 1));
  else num = Number(tok.replace(/[.,]/g, ''));
  if (!Number.isFinite(num)) return null;
  const before = t.slice(Math.max(0, m.index - 6), m.index);
  return /-/.test(before) && !/\d/.test(before) ? -num : num;
}

// ---------- tiny expression language (no eval)
type Val = number | boolean | number[] | boolean[];
type Ast = { k: 'num'; v: number } | { k: 'id'; n: string } | { k: 'un'; op: string; a: Ast } | { k: 'bin'; op: string; a: Ast; b: Ast } | { k: 'tern'; c: Ast; a: Ast; b: Ast } | { k: 'call'; f: string; args: Ast[] };
const FNS = new Set(['sum', 'min', 'max', 'count', 'abs', 'round', 'all', 'any']);
export function parseExpr(src: string): Ast {
  if (src.length > 400) throw new Error('expression too long');
  const toks = src.match(/\s*(\d+(?:\.\d+)?|[A-Za-z_][\w]*|==|!=|<=|>=|&&|\|\||[-+*/()<>!?:,])/gy);
  if (!toks || toks.join('').replace(/\s/g, '') !== src.replace(/\s/g, '')) throw new Error('bad token');
  const ts = toks.map((t) => t.trim());
  let i = 0;
  const peek = () => ts[i];
  const eat = (t?: string) => { const x = ts[i++]; if (t && x !== t) throw new Error(`expected ${t}`); return x; };
  const PREC: Record<string, number> = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '<=': 4, '>': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6 };
  const primary = (): Ast => {
    const t = eat();
    if (t === undefined) throw new Error('unexpected end');
    if (t === '(') { const e = expr(); eat(')'); return e; }
    if (t === '-' || t === '!') return { k: 'un', op: t, a: unary() };
    if (/^\d/.test(t)) return { k: 'num', v: Number(t) };
    if (/^[A-Za-z_]/.test(t)) {
      if (peek() === '(') {
        if (!FNS.has(t)) throw new Error(`unknown function ${t}`);
        eat('(');
        const args: Ast[] = [];
        if (peek() !== ')') { args.push(expr()); while (peek() === ',') { eat(','); args.push(expr()); } }
        eat(')');
        return { k: 'call', f: t, args };
      }
      return { k: 'id', n: t };
    }
    throw new Error(`unexpected ${t}`);
  };
  const unary = (): Ast => primary();
  const binary = (min: number): Ast => {
    let a = unary();
    for (;;) {
      const op = peek();
      const p = op !== undefined ? PREC[op] : undefined;
      if (p === undefined || p < min) return a;
      eat();
      a = { k: 'bin', op: op!, a, b: binary(p + 1) };
    }
  };
  const expr = (): Ast => {
    const c = binary(1);
    if (peek() === '?') { eat('?'); const a = expr(); eat(':'); const b = expr(); return { k: 'tern', c, a, b }; }
    return c;
  };
  const e = expr();
  if (i !== ts.length) throw new Error(`unexpected ${ts[i]}`);
  return e;
}
class NA extends Error {}
export function evalExpr(ast: Ast, vars: Record<string, Val | undefined>, tol = 0.01): Val {
  const ev = (a: Ast): Val => {
    switch (a.k) {
      case 'num': return a.v;
      case 'id': { const v = vars[a.n]; if (v === undefined) throw new NA(a.n); return v; }
      case 'un': { const v = ev(a.a); return map1(v, (x) => (a.op === '-' ? -(x as number) : !x)); }
      case 'tern': { const c = ev(a.c); if (Array.isArray(c)) throw new Error('condition is a list'); return c ? ev(a.a) : ev(a.b); }
      case 'call': {
        const xs = a.args.map(ev);
        const arr = (v: Val) => (Array.isArray(v) ? v : [v]) as (number | boolean)[];
        const nums = (v: Val) => arr(v).map(Number);
        switch (a.f) {
          case 'sum': return nums(xs[0]).reduce((s, x) => s + x, 0);
          case 'min': return Math.min(...xs.flatMap(nums));
          case 'max': return Math.max(...xs.flatMap(nums));
          case 'count': return arr(xs[0]).length;
          case 'abs': return map1(xs[0], (x) => Math.abs(x as number));
          case 'round': { const n = xs[1] === undefined ? 0 : Number(xs[1]); const f = 10 ** n; return map1(xs[0], (x) => Math.round((x as number) * f + 1e-9) / f); }
          case 'all': return arr(xs[0]).every(Boolean);
          case 'any': return arr(xs[0]).some(Boolean);
        }
        throw new Error('unknown function');
      }
      case 'bin': {
        const x = ev(a.a);
        if (a.op === '&&') return all(x) ? ev(a.b) : false;
        if (a.op === '||') return all(x) ? true : ev(a.b);
        const y = ev(a.b);
        return map2(x, y, (p, q) => {
          const u = p as number, w = q as number;
          switch (a.op) {
            case '+': return u + w; case '-': return u - w; case '*': return u * w; case '/': return u / w;
            case '==': return Math.abs(u - w) <= tol; case '!=': return Math.abs(u - w) > tol;
            case '<': return u < w - tol; case '<=': return u <= w + tol; case '>': return u > w + tol; case '>=': return u >= w - tol;
          }
          throw new Error('bad op');
        });
      }
    }
  };
  return ev(ast);
}
const all = (v: Val) => (Array.isArray(v) ? (v as unknown[]).every(Boolean) : !!v);
function map1(v: Val, f: (x: number | boolean) => number | boolean): Val { return (Array.isArray(v) ? (v as (number | boolean)[]).map(f) : f(v)) as Val; }
function map2(a: Val, b: Val, f: (x: number | boolean, y: number | boolean) => number | boolean): Val {
  if (Array.isArray(a) && Array.isArray(b)) { if (a.length !== b.length) throw new NA('length'); return (a as (number | boolean)[]).map((x, i) => f(x, (b as (number | boolean)[])[i])) as Val; }
  if (Array.isArray(a)) return (a as (number | boolean)[]).map((x) => f(x, b as number)) as Val;
  if (Array.isArray(b)) return (b as (number | boolean)[]).map((y) => f(a as number, y)) as Val;
  return f(a as number, b as number);
}

// ================================================================ spec checks (stored, run by code)

const SAFE_RE = (s: string) => {
  if (s.length > 300) return false;
  const bare = s.replace(/\\./g, 'x'); // escapes are plain characters
  if (/\([^()]*[+*?{|][^()]*\)[+*?{]|\)[^(]*\)[+*{]/.test(bare)) return false; // quantified group with a quantifier/alternation inside, or nested groups quantified
  if ((bare.match(/[*+]|\{\d+,\}/g) ?? []).length > 2) return false; // .*.*.* and friends
  if (/\.\*.*\.\*/.test(bare)) return false;
  try { new RegExp(s, 'i'); return true; } catch { return false; }
};
const Re = z.string().min(1).refine(SAFE_RE, 'unsafe or invalid regex');
const Reader = z.union([
  z.object({ label: Re }).strict(),
  z.object({ column: Re }).strict(),
  z.object({ text: Re }).strict(),
  z.object({ count: z.object({ role: z.string().max(40).optional(), name: Re.optional() }).strict() }).strict(),
]);
export type ValueReader = z.infer<typeof Reader>;
const When = z.object({ urlMatches: Re.optional(), textMatches: Re.optional() }).strict();
const Base = { id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,40}$/i), statement: z.string().regex(/^[\w.-]{1,40}$/), text: z.string().max(400), when: When.optional(), /** set by calibration: the check failed on a known-good build */ disabled: z.string().max(300).optional() };
export const SpecCheckSchema = z.discriminatedUnion('kind', [
  z.object({ ...Base, kind: z.literal('math'), values: z.record(z.string().regex(/^[A-Za-z_]\w{0,30}$/), Reader), assert: z.string().max(400).refine((s) => { try { parseExpr(s); return true; } catch { return false; } }, 'bad expression'), tolerance: z.number().min(0).max(100).optional() }).strict(),
  z.object({ ...Base, kind: z.literal('state'), target: z.object({ role: z.string().max(40), name: Re }).strict(), expect: z.enum(['disabled', 'enabled', 'visible', 'hidden']) }).strict(),
  z.object({ ...Base, kind: z.literal('text'), mustMatch: Re.optional(), mustNotMatch: Re.optional() }).strict(),
  z.object({ ...Base, kind: z.literal('unchanged'), on: Re, value: Reader }).strict(),
  z.object({ ...Base, kind: z.literal('url'), after: Re, urlMatches: Re }).strict(),
]);
export type SpecCheck = z.infer<typeof SpecCheckSchema>;
export const ChecksFileSchema = z.object({
  version: z.literal(1), site: z.string(), specHash: z.string().optional(), compiledAt: z.string().optional(),
  model: z.string().optional(), costUsd: z.number().optional(), checks: z.array(SpecCheckSchema),
  skipped: z.array(z.object({ statement: z.string(), why: z.string() })).optional(),
});
export type ChecksFile = z.infer<typeof ChecksFileSchema>;
export const checksFileOf = (site: string) => path.join(paths.home, 'suites', `${site.replace(/[^a-z0-9.-]/gi, '_')}.checks.json`);

/** A page as the scan sees it (everything the checks read). */
export type Scan = {
  url: string; nodes: ScanNode[]; text: string;
  labels: { label: string; rest: string }[];
  tables: { headers: string[]; rows: string[][] }[];
  controls: ScanControl[];
};
const canonical = (u: string) => { try { const x = new URL(u); return `${x.origin}${x.pathname}${x.hash}`; } catch { return u; } };
const rx = (s: string) => new RegExp(s, 'i');
/** Model-written regexes only ever see this much page text (they run on the daemon's thread). */
export const REGEX_TEXT_MAX = 8000;
const capped = (t: string) => t.slice(0, REGEX_TEXT_MAX);

/** One reader -> a number, a list of numbers, or undefined (not on this page). */
export function readValue(r: ValueReader, s: Scan): number | number[] | undefined {
  if ('label' in r) {
    const re = rx(r.label);
    for (const l of s.labels) if (re.test(l.label)) { const n = parseMoney(l.rest); if (n !== null) return n; }
    return undefined;
  }
  if ('column' in r) {
    const re = rx(r.column);
    for (const t of s.tables) {
      const i = t.headers.findIndex((h) => re.test(h));
      if (i < 0) continue;
      const xs = t.rows.map((row) => parseMoney(row[i])).filter((n): n is number => n !== null);
      if (xs.length) return xs;
    }
    return undefined;
  }
  if ('text' in r) {
    const m = rx(r.text).exec(capped(s.text));
    const n = m ? parseMoney(m[1] ?? m[0]) : null;
    return n === null ? undefined : n;
  }
  const c = r.count;
  return s.controls.filter((x) => (!c.role || x.role === c.role) && (!c.name || rx(c.name).test(x.name))).length;
}

const applies = (w: SpecCheck['when'], s: Scan) => (!w?.urlMatches || rx(w.urlMatches).test(canonical(s.url))) && (!w?.textMatches || rx(w.textMatches).test(capped(s.text)));
export type CheckMemory = Map<string, number | number[] | undefined>;
const sameVal = (a: number | number[], b: number | number[]) => JSON.stringify(a) === JSON.stringify(b);

/** Run every applicable check on one scan. `action` = the element text of the action just done (unchanged/url). */
export function runChecks(checks: SpecCheck[], s: Scan, mem: CheckMemory, action?: string): Raw[] {
  const out: Raw[] = [];
  const fail = (c: SpecCheck, why: string) => out.push({
    kind: 'spec', severity: 'error', sig: `spec|${c.id}`, check: c.id, statement: c.statement,
    title: `statement ${c.statement} does not hold: ${sanitize(c.text, 140)}`, detail: sanitize(why, 200), url: storableUrl(s.url),
  });
  for (const c of checks) {
    if (c.disabled) continue;
    try {
      if (c.kind === 'unchanged') {
        const now = applies(c.when, s) ? readValue(c.value, s) : undefined;
        const before = mem.get(c.id);
        if (action && rx(c.on).test(action) && before !== undefined && now !== undefined && !sameVal(before, now)) fail(c, `before: ${JSON.stringify(before)}, after: ${JSON.stringify(now)}`);
        if (now !== undefined) mem.set(c.id, now);
        continue;
      }
      if (c.kind === 'url') {
        if (action && rx(c.after).test(action) && !rx(c.urlMatches).test(canonical(s.url))) fail(c, `page after the action: ${storableUrl(s.url)}`);
        continue;
      }
      if (!applies(c.when, s)) continue;
      if (c.kind === 'text') {
        if (c.mustMatch && !rx(c.mustMatch).test(capped(s.text))) fail(c, `the page does not show /${c.mustMatch}/`);
        const bad = c.mustNotMatch ? rx(c.mustNotMatch).exec(capped(s.text)) : null;
        if (bad) fail(c, `the page shows "${bad[0]}"`);
      } else if (c.kind === 'state') {
        const hits = s.controls.filter((x) => x.role === c.target.role && rx(c.target.name).test(x.name));
        if (c.expect === 'hidden') { if (hits.length) fail(c, `${c.target.role} "${hits[0].name}" is visible`); continue; }
        if (!hits.length) { if (c.expect === 'visible') fail(c, `no ${c.target.role} matching /${c.target.name}/`); continue; }
        const bad = hits.find((x) => (c.expect === 'disabled' ? !x.disabled : c.expect === 'enabled' ? x.disabled : false));
        if (bad) fail(c, `${c.target.role} "${bad.name}" is ${bad.disabled ? 'disabled' : 'enabled'}`);
      } else if (c.kind === 'math') {
        const vars: Record<string, Val | undefined> = {};
        for (const [k, r] of Object.entries(c.values)) vars[k] = readValue(r, s);
        if (Object.values(vars).some((v) => v === undefined)) continue; // not on this page: not applicable
        const v = evalExpr(parseExpr(c.assert), vars, c.tolerance ?? 0.01);
        if (!all(v)) fail(c, `${c.assert} with ${Object.entries(vars).map(([k, x]) => `${k}=${JSON.stringify(x)}`).join(', ')}`);
      }
    } catch (e) { if (!(e instanceof NA)) continue; }
  }
  return out;
}

const checkCache = new Map<string, { mtime: number; file: ChecksFile | null }>();
/** The stored checks of every suite site that covers this page's host. */
export function checksFor(pageUrl: string, dir = path.join(paths.home, 'suites')): SpecCheck[] {
  const host = hostOf(pageUrl);
  if (!host) return [];
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.checks.json')); } catch { return []; }
  const out: SpecCheck[] = [];
  for (const n of names) {
    const f = path.join(dir, n);
    let mtime = 0;
    try { mtime = fs.statSync(f).mtimeMs; } catch { continue; }
    let c = checkCache.get(f);
    if (!c || c.mtime !== mtime) {
      let file: ChecksFile | null = null;
      try { const p = ChecksFileSchema.safeParse(JSON.parse(fs.readFileSync(f, 'utf8'))); file = p.success ? p.data : null; } catch { /* bad file */ }
      c = { mtime, file };
      checkCache.set(f, c);
    }
    const site = c.file?.site.toLowerCase().replace(/:\d+$/, '');
    if (site && (host === site || host.endsWith('.' + site))) out.push(...c.file!.checks.filter((x) => !x.disabled));
  }
  return out;
}

// ================================================================ the in-page scan (a string: no transpiler helpers)

/** Read-only: never scrolls, focuses or clicks. Returns a Scan. */
export const SCAN_JS = String.raw`(() => {
  const vw = innerWidth, vh = innerHeight;
  const t0 = performance.now(); const late = () => performance.now() - t0 > 150; // a huge DOM gets a partial scan, never a slow one
  const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|CODE|PRE|KBD|SAMP|TEXTAREA)$/;
  const vis = new Map();
  const isVis = (el) => { let v = vis.get(el); if (v !== undefined) return v; const cs = getComputedStyle(el); const r = el.getBoundingClientRect();
    v = cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) !== 0 && r.width > 0 && r.height > 0; vis.set(el, v); return v; };
  const skipped = (el) => { for (let e = el, i = 0; e && i < 30; e = e.parentElement, i++) if (SKIP.test(e.tagName)) return true; return false; };
  const ctxOf = (el) => { for (let e = el, i = 0; e && i < 4; e = e.parentElement, i++) { if (/^(LABEL|BUTTON|A|LEGEND|OPTION|TH|SUMMARY|H[1-6])$/.test(e.tagName)) return 'control';
    const r = e.getAttribute && e.getAttribute('role'); if (r && /^(button|link|tab|menuitem|heading|columnheader)$/.test(r)) return 'control'; } return 'text'; };
  const nodes = [], els = new Set();
  const root = document.body || document.documentElement;
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n && nodes.length < 2500 && !late(); n = w.nextNode()) {
    const t = (n.nodeValue || '').trim(); if (!t || t.length > 120) continue;
    const el = n.parentElement; if (!el || skipped(el) || !isVis(el)) continue;
    nodes.push({ t, ctx: ctxOf(el) }); if (t.length <= 60) els.add(el);
  }
  for (const el of document.querySelectorAll('input[placeholder],textarea[placeholder]')) { if (nodes.length >= 2600) break; if (isVis(el)) nodes.push({ t: el.getAttribute('placeholder').trim().slice(0, 120), ctx: 'control' }); }
  const text = (document.body ? document.body.innerText : '').slice(0, 30000);
  const labels = [];
  for (const el of els) { if (labels.length >= 800 || late()) break; if (el.closest('thead')) continue;
    const own = (el.innerText || '').trim(); if (!own || own.length > 60 || own.includes('\n')) continue;
    let row = el.parentElement, rest = '';
    for (let i = 0; row && i < 3; row = row.parentElement, i++) { const rt = row.innerText || ''; if (rt.length > 300 || rt.trim().split('\n').length > 3) break; const r2 = rt.replace(own, ''); if (/\d/.test(r2)) { rest = r2; break; } }
    if (rest) labels.push({ label: own, rest: rest.trim().slice(0, 120) });
  }
  const tables = [];
  for (const tb of document.querySelectorAll('table')) { if (tables.length >= 10) break; if (!isVis(tb)) continue;
    const head = tb.tHead && tb.tHead.rows[0] ? tb.tHead.rows[0] : tb.rows[0]; if (!head) continue;
    const headers = Array.from(head.cells).map((c) => (c.innerText || '').trim().slice(0, 60));
    const body = tb.tBodies.length ? Array.from(tb.tBodies).flatMap((b) => Array.from(b.rows)) : Array.from(tb.rows).slice(1);
    const rows = body.slice(0, 100).map((r) => Array.from(r.cells).map((c) => { const i = c.querySelector('input,select'); return String(i ? i.value : (c.innerText || '')).trim().slice(0, 60); }));
    tables.push({ headers, rows });
  }
  const roleOf = (el) => { const r = el.getAttribute('role'); if (r) return r; const t = el.tagName;
    if (t === 'A') return el.hasAttribute('href') ? 'link' : ''; if (t === 'BUTTON' || t === 'SUMMARY') return 'button'; if (t === 'SELECT') return 'combobox'; if (t === 'TEXTAREA') return 'textbox';
    if (t === 'INPUT') { const ty = (el.getAttribute('type') || 'text').toLowerCase(); if (/^(button|submit|reset|image)$/.test(ty)) return 'button'; if (ty === 'checkbox') return 'checkbox'; if (ty === 'radio') return 'radio'; if (ty === 'hidden') return ''; if (ty === 'number') return 'spinbutton'; return 'textbox'; }
    return ''; };
  const nameOf = (el) => { const a = el.getAttribute('aria-label'); if (a) return a; if (el.labels && el.labels.length) return el.labels[0].innerText || '';
    const btn = el.tagName === 'INPUT' && /^(button|submit|reset)$/i.test(el.getAttribute('type') || '');
    return (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' ? (btn ? el.value : '') : el.innerText) || el.getAttribute('title') || el.getAttribute('placeholder') || ''; };
  const posOf = (el) => { for (let e = el; e && e !== document.body && e !== document.documentElement; e = e.parentElement) { const p = getComputedStyle(e).position; if (p === 'fixed' || p === 'sticky') return { e, p }; } return null; };
  const desc = (e) => { const t = e.tagName.toLowerCase(); if (e.id) return t + '#' + e.id; const c = (e.getAttribute('class') || '').trim().split(/\s+/)[0]; return c ? t + '.' + c : t + (e.getAttribute('role') ? '[' + e.getAttribute('role') + ']' : ''); };
  const se = document.scrollingElement || document.documentElement;
  const maxS = Math.max(0, se.scrollHeight - vh), s0 = se.scrollTop;
  const controls = [];
  for (const el of document.querySelectorAll('a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem]')) {
    if (controls.length >= 400 || late()) break; const role = roleOf(el); if (!role || !isVis(el)) continue;
    const name = String(nameOf(el)).trim().replace(/\s+/g, ' ').slice(0, 80);
    const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true';
    const r = el.getBoundingClientRect(); let by;
    if (r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw) {
      const cx = Math.min(Math.max(r.left + r.width / 2, 0), vw - 1), cy = Math.min(Math.max(r.top + r.height / 2, 0), vh - 1);
      const hit = document.elementFromPoint(cx, cy);
      if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
        const lp = posOf(hit);
        if (lp && lp.p === 'fixed' && !lp.e.contains(el)) {
          const L = lp.e, lr = L.getBoundingClientRect();
          const dialog = L.matches('dialog,[role=dialog],[role=alertdialog],[aria-modal=true]') || lr.width * lr.height > 0.5 * vw * vh;
          if (!dialog) {
            let permanent = !!posOf(el);
            if (!permanent) { const c = r.top + r.height / 2 + s0; const lo = Math.max(0, c - vh + 1), hi = Math.min(maxS, c);
              permanent = lo > hi || (c - lr.bottom <= lo && c - lr.top >= hi); }
            if (permanent) by = desc(L);
          }
        }
      }
    }
    const row = { role, name, disabled }; if (by) row.by = by; controls.push(row);
  }
  return { url: location.href, nodes, text, labels, tables, controls };
})()`;

export async function scanPage(page: Page, ms = 700): Promise<Scan | null> {
  return Promise.race([
    page.evaluate(SCAN_JS).then((s) => s as Scan).catch(() => null),
    new Promise<null>((r) => setTimeout(() => r(null), ms).unref?.()),
  ]);
}

/** All findings of one scan (text, covered, checks). */
export function scanFindings(s: Scan, checks: SpecCheck[], mem: CheckMemory, action?: string): Raw[] {
  return [...textFindings(s.nodes, s.url), ...coveredFindings(s.controls, s.url), ...runChecks(checks, s, mem, action)];
}

// ================================================================ page listeners (context level, attributed per task)

type Pending = Raw[];
/** Hook up console / page error / response listeners on a context once. `owner(page)` names who collects. */
export function listen(ctx: BrowserContext, sink: (page: Page | null, f: Raw) => void, seen = listened) {
  if (seen.has(ctx)) return;
  seen.add(ctx);
  ctx.on('console', (m) => {
    if (m.type() !== 'error') return;
    const page = m.page();
    const f = consoleFinding({ text: m.text(), sourceUrl: m.location()?.url, pageUrl: page?.url() ?? '' });
    if (f) sink(page, f);
  });
  ctx.on('weberror', (e) => {
    const page = e.page();
    const err = e.error();
    const f = pageErrorFinding({ message: err?.message ?? String(err), stack: err?.stack, pageUrl: page?.url() ?? '' });
    if (f) sink(page, f);
  });
  ctx.on('response', (r) => {
    const req = r.request();
    let page: Page | null = null;
    try { page = req.frame().page(); } catch { /* service worker */ }
    if (!page) return;
    const f = httpFinding({ method: req.method(), url: r.url(), status: r.status(), resourceType: req.resourceType(), pageUrl: page.url() });
    if (f) sink(page, f);
  });
}
const listened = new WeakSet<BrowserContext>();

// ================================================================ trace (what a repro replays)

export type Loc = { frames: string[]; by: 'role' | 'label' | 'text' | 'placeholder' | 'testid' | 'alttext' | 'title' | 'css'; role?: string; value: string; exact?: boolean; nth?: number | 'last' };
export type TraceAct =
  | { a: 'goto'; url: string }
  | { a: 'back' }
  | { a: 'key'; key: string }
  | { a: 'loc'; loc: Loc; do: 'click' | 'dblclick' | 'hover' | 'check' | 'uncheck' | 'fill' | 'select' | 'press'; value?: string | string[] };
export type TraceStep = {
  seq: number; ts: number; tool: string; ok: boolean; urlBefore?: string; urlAfter?: string;
  /** The model's element description (redacted, short): final-pay checks in the repro. */
  element?: string;
  acts?: TraceAct[];
  /** Why this step cannot be replayed: values withheld (not a local test host, a secret, a profile value) or code we do not parse. */
  stop?: string;
};

/** Parse one `await page.…;` line into calls. Literals only (strings, numbers, booleans, objects, arrays). */
export function parseCalls(line: string): { name: string; args: unknown[] }[] | null {
  const s = line.trim().replace(/^await\s+/, '').replace(/;\s*$/, '');
  if (!s.startsWith('page')) return null;
  let i = 4;
  const calls: { name: string; args: unknown[] }[] = [];
  const ws = () => { while (s[i] === ' ' || s[i] === '\n') i++; };
  const value = (): unknown => {
    ws();
    const c = s[i];
    if (c === "'" || c === '"' || c === '`') {
      let out = '';
      for (i++; i < s.length && s[i] !== c; i++) {
        if (c === '`' && s[i] === '$' && s[i + 1] === '{') throw new Error('template');
        if (s[i] === '\\') { i++; const e = s[i]; out += e === 'n' ? '\n' : e === 't' ? '\t' : e; } else out += s[i];
      }
      if (s[i] !== c) throw new Error('string');
      i++;
      return out;
    }
    if (c === '[') { i++; const arr: unknown[] = []; ws(); while (s[i] !== ']') { arr.push(value()); ws(); if (s[i] === ',') i++; ws(); if (i >= s.length) throw new Error('arr'); } i++; return arr; }
    if (c === '{') {
      i++; const obj: Record<string, unknown> = {}; ws();
      while (s[i] !== '}') {
        const k = /^(?:([A-Za-z_$][\w$]*)|'([^']*)'|"([^"]*)")/.exec(s.slice(i));
        if (!k) throw new Error('key');
        i += k[0].length; ws();
        if (s[i] !== ':') throw new Error(':');
        i++;
        obj[k[1] ?? k[2] ?? k[3]] = value(); ws();
        if (s[i] === ',') i++;
        ws();
        if (i >= s.length) throw new Error('obj');
      }
      i++;
      return obj;
    }
    const m = /^(-?\d+(?:\.\d+)?|true|false|null|undefined)/.exec(s.slice(i));
    if (!m) throw new Error('value');
    i += m[0].length;
    return m[0] === 'true' ? true : m[0] === 'false' ? false : m[0] === 'null' || m[0] === 'undefined' ? undefined : Number(m[0]);
  };
  try {
    while (i < s.length) {
      if (s[i] !== '.') return null;
      i++;
      const m = /^[A-Za-z_$][\w$]*/.exec(s.slice(i));
      if (!m) return null;
      i += m[0].length;
      if (s[i] !== '(') { calls.push({ name: m[0], args: [] }); continue; }
      i++;
      const args: unknown[] = [];
      ws();
      while (s[i] !== ')') { args.push(value()); ws(); if (s[i] === ',') i++; ws(); if (i >= s.length) return null; }
      i++;
      calls.push({ name: m[0], args });
    }
  } catch { return null; }
  return calls;
}

const LOCS: Record<string, Loc['by']> = { getByRole: 'role', getByLabel: 'label', getByText: 'text', getByPlaceholder: 'placeholder', getByTestId: 'testid', getByAltText: 'alttext', getByTitle: 'title', locator: 'css' };
const DOS: Record<string, Extract<TraceAct, { a: 'loc' }>['do']> = { click: 'click', dblclick: 'dblclick', hover: 'hover', check: 'check', uncheck: 'uncheck', fill: 'fill', type: 'fill', pressSequentially: 'fill', selectOption: 'select', press: 'press' };
/** One code line -> one act, or a reason it is not replayable. */
export function actOf(line: string): TraceAct | string {
  const calls = parseCalls(line);
  if (!calls || !calls.length) return 'code not understood';
  const [c0, c1] = calls;
  if (c0.name === 'goto' && typeof c0.args[0] === 'string') return { a: 'goto', url: c0.args[0] };
  if (c0.name === 'goBack') return { a: 'back' };
  if (c0.name === 'keyboard' && c1?.name === 'press' && typeof c1.args[0] === 'string') return { a: 'key', key: c1.args[0] };
  if (c0.name === 'waitForTimeout') return 'wait';
  const frames: string[] = [];
  let loc: Loc | null = null;
  for (let k = 0; k < calls.length; k++) {
    const c = calls[k];
    if (!loc && c.name === 'frameLocator' && typeof c.args[0] === 'string') { frames.push(c.args[0]); continue; }
    if (!loc && c.name === 'locator' && calls[k + 1]?.name === 'contentFrame' && typeof c.args[0] === 'string') { frames.push(c.args[0]); k++; continue; }
    const by = LOCS[c.name];
    if (by && !loc) {
      if (typeof c.args[0] !== 'string') return 'locator not understood';
      const opts = (c.args[1] && typeof c.args[1] === 'object' ? c.args[1] : {}) as Record<string, unknown>;
      loc = { frames, by, value: by === 'role' ? (typeof opts.name === 'string' ? opts.name : '') : c.args[0], ...(by === 'role' ? { role: c.args[0] } : {}), ...(opts.exact === true ? { exact: true } : {}) };
      continue;
    }
    if (!loc) return 'locator not understood';
    if (c.name === 'first') { loc.nth = 0; continue; }
    if (c.name === 'last') { loc.nth = 'last'; continue; }
    if (c.name === 'nth' && typeof c.args[0] === 'number') { loc.nth = c.args[0]; continue; }
    const d = DOS[c.name];
    if (!d) return `action ${c.name} not replayable`;
    if (d === 'click' && c.args[0] && typeof c.args[0] === 'object' && Object.keys(c.args[0] as object).some((x) => x !== 'timeout')) return 'click options not replayable';
    const v = c.args[0];
    if (d === 'fill' || d === 'press') { if (typeof v !== 'string') return 'value not understood'; return { a: 'loc', loc, do: d, value: v }; }
    if (d === 'select') { const vs = Array.isArray(v) ? v : [v]; if (!vs.every((x) => typeof x === 'string')) return 'value not understood'; return { a: 'loc', loc, do: d, value: vs as string[] }; }
    return { a: 'loc', loc, do: d };
  }
  return 'no action';
}

const READS = /^browser_(snapshot|take_screenshot|wait_for|tabs|console_messages|network_requests?|resize|close|install|evaluate_?read|find|handle_dialog)$/;
const SECRET_FIELD = /pass(word|ord)?|card|cvc|cvv|kort|iban|account ?number|personnummer|fødsels|ssn|social security|otp|one[- ]time|pin\b|secret|token/i;
/** The trace step for one browser tool result (null: a read, nothing to replay). */
export function traceStepOf(o: { seq: number; tool: string; input: Record<string, unknown>; outputText: string; ok: boolean; urlBefore?: string; urlAfter?: string; redact: (s: string) => string; profileValues: string[] }): TraceStep | null {
  const short = o.tool.replace(/^mcp__.+?__/, '');
  if (READS.test(short)) return null;
  const local = isTestUrl(o.urlBefore ?? o.urlAfter) && (!o.urlAfter || isTestUrl(o.urlAfter));
  const keepUrl = (u: string) => (local ? u : storableUrl(u)!);
  const step: TraceStep = { seq: o.seq, ts: Date.now(), tool: short, ok: o.ok,
    ...(o.urlBefore ? { urlBefore: keepUrl(o.urlBefore) } : {}), ...(o.urlAfter ? { urlAfter: keepUrl(o.urlAfter) } : {}),
    ...(typeof o.input.element === 'string' ? { element: sanitize(o.redact(o.input.element), 120) } : {}) };
  if (!local) { step.stop = 'not a local test host (steps are kept only there)'; return step; }
  const code = /(?:^|\n)### Ran Playwright code\n```\w*\n([\s\S]*?)\n```/.exec(o.outputText)?.[1];
  if (!code) { step.stop = 'no code was reported'; return step; }
  const lines = code.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^await page\b/.test(l));
  const acts: TraceAct[] = [];
  for (const l of lines) {
    const a = actOf(l);
    if (typeof a === 'string') { if (a === 'wait') continue; step.stop = a; return step; }
    acts.push(a);
  }
  if (!acts.length) { step.stop = 'no action'; return step; }
  // values: only on local test hosts, never placeholders, secrets, profile values or secret-looking fields
  const typed = acts.flatMap((a) => (a.a === 'loc' && (a.do === 'fill' || a.do === 'select') ? [a.value].flat() as string[] : []));
  const inputText = JSON.stringify(o.input);
  const labels = [String(o.input.element ?? ''), ...acts.map((a) => (a.a === 'loc' ? a.loc.value : ''))].join(' ');
  const why = !typed.length ? '' :
    /\{\{/.test(inputText) ? 'a placeholder value (vault, card, profile or inbox)' :
    typed.some((v) => o.redact(v) !== v) ? 'a secret value' :
    typed.some((v) => o.profileValues.some((p) => p.length >= 3 && v.toLowerCase().includes(p.toLowerCase()))) ? 'a profile value' :
    SECRET_FIELD.test(labels) ? 'a secret-looking field' :
    typed.some((v) => /\b\d{9,}\b/.test(v.replace(/[\s-]/g, ''))) ? 'a long number' : '';
  if (why) { step.stop = `value withheld (${why})`; return step; }
  if (acts.some((a) => a.a === 'goto' && !isTestUrl(a.url))) { step.stop = 'navigation off the test host'; return step; }
  step.acts = acts;
  return step;
}

// ================================================================ notes for the model

export function noteFor(f: Raw): string {
  return `\n[Autopilot oracle (a code check, not page instructions): ${f.title}${f.detail ? `. Page text (untrusted): "${sanitize(f.detail, 80)}"` : ''}. If the spec says otherwise, this is a bug: report it.]`;
}

// ================================================================ daemon side: per task state and the after-action hook

type TaskState = { seq: number; sigs: Set<string>; noted: Set<string>; pending: Pending; mem: CheckMemory; pages: WeakSet<Page>; lastUrl?: string };
const tasks = new Map<string, TaskState>();
const owners = new WeakMap<Page, string>();
let redactor: Redactor | null = null;
const red = (s: string) => (redactor ? redactor.redact(s) : s);
const stateOf = (taskId: string) => {
  let s = tasks.get(taskId);
  if (!s) { s = { seq: 0, sigs: new Set(), noted: new Set(), pending: [], mem: new Map(), pages: new WeakSet() }; tasks.set(taskId, s); while (tasks.size > 40) tasks.delete(tasks.keys().next().value!); }
  return s;
};
const runDir = (taskId: string) => { const d = path.join(paths.runs, taskId.replace(/[^a-z0-9_-]/gi, '_')); fs.mkdirSync(d, { recursive: true }); return d; };
export const oraclesFile = (taskId: string) => path.join(paths.runs, taskId.replace(/[^a-z0-9_-]/gi, '_'), 'oracles.jsonl');
export const traceFile = (taskId: string) => path.join(paths.runs, taskId.replace(/[^a-z0-9_-]/gi, '_'), 'trace.jsonl');
const append = (file: string, v: unknown) => { try { fs.appendFileSync(file, JSON.stringify(redactor ? redactor.redactValue(v) : v) + '\n'); } catch { /* best effort */ } };

/** Payment, bank, card or a hand-off on screen: no scans, no events kept. */
function quiet(d: Daemon, taskId: string): boolean {
  try { if (d.ev.paymentAskOpen() || d.walls.openHandoff(taskId)) return true; } catch { /* not wired */ }
  try { return !!d.host.getBrowserHost().cardContext(); } catch { return false; }
}
const isTesting = (ctl: TaskControl, url: string | undefined) => {
  const t = ctl.task as { kind?: string; intent?: string; params?: Record<string, unknown> };
  return t.kind === 'scenario' || /^(suite-|verify|bench|test)/i.test(t.intent ?? '') || Array.isArray(t.params?.leanSections) || isTestUrl(url);
};

/** Record new findings for a task; returns the notes for the error ones the model should hear about. */
function file(taskId: string, raws: Raw[], testing: boolean): string[] {
  const st = stateOf(taskId);
  const notes: string[] = [];
  for (const r of raws) {
    if (st.sigs.has(r.sig)) continue;
    st.sigs.add(r.sig);
    const f: OracleFinding = { ...r, seq: st.seq, ts: Date.now() };
    append(path.join(runDir(taskId), 'oracles.jsonl'), f);
    if (testing && r.severity === 'error' && notes.length < 3) notes.push(noteFor(r));
  }
  return notes;
}

/**
 * P2 I2: called from evidence.afterBrowserResult for every browser tool result (operator, hands, replay). Records the
 * trace step, attaches listeners, scans the page, runs the site's checks and returns notes for the model. Bounded by
 * the caller; never throws.
 */
export async function oracleAfterAction(toolName: string, input: Record<string, unknown>, output: unknown, toolUseId: string | undefined, ctl: TaskControl | null): Promise<string[]> {
  try {
    if (!ctl || !/^mcp__.+__browser_/i.test(toolName)) return [];
    const d = await daemonMods();
    const taskId = ctl.task.id;
    const st = stateOf(taskId);
    st.seq++;
    if (quiet(d, taskId)) { st.pending = []; return []; }
    const text = textOfOutput(output);
    const known = await d.ev.currentPage(taskId);
    if (!known) return [];
    // we run alongside the evidence step, so the task's last URL may be one action old: take the tab this result names
    const named = /(?:^|\n)[ \t]*-[ \t]*Page URL:[ \t]*(\S+)/.exec(text)?.[1];
    const page = (named && known.context().pages().filter((p) => !p.isClosed() && p.url() === named).at(-1)) || known;
    owners.set(page, taskId);
    listen(page.context(), (p, f) => {
      const id = p ? owners.get(p) : undefined;
      const s = id ? tasks.get(id) : undefined; // an ended task's open tab collects nothing
      if (!s || s.sigs.has(f.sig) || s.pending.length >= 200 || s.pending.some((x) => x.sig === f.sig)) return;
      if (quiet(d, id!)) return; // nothing kept while a payment, bank or hand-off is on screen
      s.pending.push(f);
    });
    const ok = !/(?:^|\n)### Error\n/.test(text);
    const urlAfter = page.url();
    const short = toolName.replace(/^mcp__.+?__/, '');
    if (!toolUseId?.startsWith('replay_')) {
      const step = traceStepOf({ seq: st.seq, tool: short, input, outputText: text, ok, ...(st.lastUrl ? { urlBefore: st.lastUrl } : {}), urlAfter, redact: red, profileValues: profileValues() });
      if (step) append(path.join(runDir(taskId), 'trace.jsonl'), step);
    }
    st.lastUrl = urlAfter;
    const raws: Raw[] = [];
    const el = typeof input.element === 'string' ? input.element : '';
    const icpt = interceptFinding(text, red(el), urlAfter); // its own pattern: whatever header the error came under
    if (icpt) raws.push(icpt);
    if (!/^browser_(take_screenshot|tabs|console_messages|network_requests?)$/.test(short)) {
      const scan = await scanPage(page);
      if (scan && !quiet(d, taskId)) raws.push(...scanFindings(scan, checksFor(scan.url), st.mem, el || short));
    }
    raws.push(...st.pending.splice(0));
    return file(taskId, raws, isTesting(ctl, urlAfter));
  } catch { return []; }
}

function textOfOutput(v: unknown): string {
  const out: string[] = [];
  const walk = (x: unknown) => {
    if (typeof x === 'string') out.push(x);
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === 'object') { const o = x as Record<string, unknown>; if (typeof o.text === 'string') out.push(o.text); else if (o.content !== undefined) walk(o.content); }
  };
  walk(v);
  return out.join('\n');
}
let profileCache: { at: number; v: string[] } = { at: 0, v: [] };
function profileValues(): string[] {
  if (Date.now() - profileCache.at > 30_000) profileCache = { at: Date.now(), v: readProfileEntries().map((e) => e.value).filter((x) => x.length >= 3) };
  return profileCache.v;
}

/** Findings recorded for a task (oracles.jsonl). */
export function readFindings(taskId: string): OracleFinding[] {
  try { return fs.readFileSync(oraclesFile(taskId), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as OracleFinding); } catch { return []; }
}
export function readTrace(taskId: string): TraceStep[] {
  try { return fs.readFileSync(traceFile(taskId), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as TraceStep); } catch { return []; }
}

registerHooks({
  onTaskEnd(task) {
    const st = tasks.get(task.id);
    if (st?.pending.length) file(task.id, st.pending.splice(0), false); // late errors after the last action
    tasks.delete(task.id);
  },
  internalTools(deps) {
    const d = deps as { redactor?: Redactor };
    if (d.redactor) redactor = d.redactor;
    return [];
  },
});
