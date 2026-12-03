// P2 C4: route-around, PROBE AND LOG ONLY (lead note: UCP / WebMCP / Web Bot Auth are detected and recorded per site,
// nothing is built on them yet), plus the "hostile site" rule.
//
// probeSite(domain): a few cheap direct fetches, only when the model asks (site_routes) or the user runs
// `autopilot routes <domain>`; never automatic. Honest UA, no cookies, robots.txt honoured for every other path,
// same-host redirects only, ≤ 6 requests per probe, one global 1 req/s limiter, a 429 from the browser respected,
// results cached 24 h in AUTOPILOT_HOME/sites/<domain>.json under `routes` (never page content).
//
// Hostile: the site itself refused automated access in the browser (hard block page, `kind: block`) on ≥ 2 different
// days in the last 30 days. Robots never marks a site hostile (it is for crawlers; staging sites disallow everything).
// Never for localhost / private hosts or shared hosting suffixes. Expires by itself; `--forget` clears it.
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import net from 'node:net';
import { paths, REPO_ROOT } from './config.js';
import http from 'node:http';
import https from 'node:https';
import dnsCb from 'node:dns';
import { readSite, siteOf } from './walls.js';

const VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version ?? '0'; } catch { return '0'; } })();
/** Honest identity for direct fetches (browser traffic is the user's own browser and is never changed). */
export const USER_AGENT = `Autopilot/${VERSION} (personal browser assistant acting for one user; not a crawler)`;
const ROBOTS_TOKEN = 'autopilot';
const CACHE_MS = 24 * 3600_000;
const MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 5_000;
const MAX_REQUESTS = 6;
/** AI / agent user agents a robots.txt may single out (recorded, for the site board). */
const AGENT_UAS = /^(gptbot|chatgpt-user|oai-searchbot|claudebot|claude-user|claude-searchbot|anthropic-ai|perplexitybot|perplexity-user|google-extended|ccbot|bytespider|applebot-extended|meta-externalagent|amazonbot|autopilot)$/i;
/** Shared hosting: one tenant's behaviour says nothing about the others. */
const SHARED_SUFFIX = /(^|\.)(myshopify\.com|vercel\.app|github\.io|netlify\.app|pages\.dev|herokuapp\.com|web\.app|firebaseapp\.com|azurewebsites\.net|onrender\.com|fly\.dev|wixsite\.com|squarespace\.com)$/i;

// ---------------------------------------------------------------- robots.txt (pure)

export interface Robots { groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[]; sitemaps: string[] }

export function parseRobots(txt: string): Robots {
  const groups: Robots['groups'] = [];
  const sitemaps: string[] = [];
  let cur: Robots['groups'][number] | null = null;
  let lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'user-agent') {
      if (!cur || !lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (key === 'sitemap') { if (val) sitemaps.push(val); continue; }
    if (!cur) continue;
    if (key === 'allow' || key === 'disallow') { if (val || key === 'allow') cur.rules.push({ allow: key === 'allow', path: val }); }
  }
  return { groups, sitemaps };
}

/** The rules that apply to us: our own group if any, else `*`. */
function ourRules(r: Robots): { allow: boolean; path: string }[] {
  const mine = r.groups.filter((g) => g.agents.includes(ROBOTS_TOKEN));
  const use = mine.length ? mine : r.groups.filter((g) => g.agents.includes('*'));
  return use.flatMap((g) => g.rules);
}

const ruleMatches = (rule: string, p: string) => {
  if (!rule) return false;
  const re = new RegExp('^' + rule.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*').replace(/\\\$$/, '$'));
  return re.test(p);
};

/** May we fetch `pathAndQuery`? Longest matching rule wins; ties go to Allow. */
export function robotsAllows(r: Robots | null, pathAndQuery: string): boolean {
  if (!r) return true;
  let best: { allow: boolean; len: number } | null = null;
  for (const rule of ourRules(r)) {
    if (!ruleMatches(rule.path, pathAndQuery)) continue;
    const len = rule.path.length;
    if (!best || len > best.len || (len === best.len && rule.allow)) best = { allow: rule.allow, len };
  }
  return best ? best.allow : true;
}

export const robotsDisallowAll = (r: Robots | null) => !!r && !robotsAllows(r, '/') && !robotsAllows(r, '/products.json');
/** Agent user agents the robots file names with a whole-site Disallow. */
export const agentBans = (r: Robots | null) => (r?.groups ?? [])
  .filter((g) => g.rules.some((x) => !x.allow && x.path === '/'))
  .flatMap((g) => g.agents.filter((a) => AGENT_UAS.test(a)));

// ---------------------------------------------------------------- hostile (pure over site memory)

export function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.test') || h.endsWith('.internal')) return true;
  if (net.isIP(h)) return isPrivateIp(h);
  return false;
}
/** Not a public unicast address: private, loopback, link-local, CGNAT, benchmark, multicast, reserved, mapped/NAT64 forms. */
export function isPrivateIp(ip: string): boolean {
  const x = ip.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (net.isIPv4(x)) {
    const [a, b] = x.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0);
  }
  if (!net.isIPv6(x)) return true; // not an address we understand: refuse
  // IPv4-mapped / compatible / NAT64: judge the embedded IPv4 (dotted or hex)
  const dotted = /^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(x);
  if (dotted) return true; // mapped/compat/NAT64 addresses are never a site's public address here
  if (/^(::ffff:|64:ff9b:)/.test(x) || /^::[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(x)) return true;
  if (x === '::1' || x === '::') return true;
  const first = parseInt(x.split(':')[0] || '0', 16);
  return (first & 0xfe00) === 0xfc00 /* fc00::/7 */ || (first & 0xffc0) === 0xfe80 /* fe80::/10 */ || (first & 0xff00) === 0xff00 /* multicast */ || first === 0x2001 && /^2001:0?db8:/.test(x);
}

export interface Hostile { since: string; last: string; days: number; why: string }
const HOSTILE_WINDOW = 30 * 86_400_000;

/** Is this site hostile now? From the wall memory's hard blocks; null if not. */
export function hostileOf(domain: string, now = Date.now(), mem = readSite(domain) as (ReturnType<typeof readSite> & { forgetAt?: string }) | null): Hostile | null {
  if (!mem || isPrivateHost(domain) || SHARED_SUFFIX.test(domain)) return null;
  const forget = mem.forgetAt ? Date.parse(mem.forgetAt) : 0;
  const blocks = mem.events.filter((e) => e.kind === 'block' && e.resolvedBy === 'blocked')
    .map((e) => Date.parse(e.at)).filter((t) => Number.isFinite(t) && t > forget && now - t < HOSTILE_WINDOW);
  const days = new Set(blocks.map((t) => new Date(t).toISOString().slice(0, 10)));
  if (days.size < 2) return null;
  return {
    since: new Date(Math.min(...blocks)).toISOString().slice(0, 10), last: new Date(Math.max(...blocks)).toISOString().slice(0, 10), days: days.size,
    why: `${domain} refused automated access on ${days.size} different days in the last 30 days`,
  };
}

export function hostileMessage(h: Hostile, domain: string): string {
  return `${h.why} (last ${h.last}). Autopilot leaves sites that say no alone: do not open it, retry or work around it. finish and tell the user this site must be done by hand. (The user can clear this with \`autopilot routes ${domain} --forget\`.)`;
}

// ---------------------------------------------------------------- site file (routes key)

const sitesDir = () => path.join(paths.home, 'sites');
const siteFile = (d: string) => path.join(sitesDir(), `${d.replace(/[^a-z0-9.-]/gi, '_')}.json`);

function readRaw(domain: string): Record<string, unknown> {
  try { const j = JSON.parse(fs.readFileSync(siteFile(domain), 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
}
/** Merge keys into sites/<domain>.json (keeps the wall memory B3 writes). */
export function patchSite(domain: string, patch: Record<string, unknown>) {
  const cur = readRaw(domain);
  const next = { domain, walls: 0, vendors: {}, resolvedBy: {}, userSeconds: 0, events: [], ...cur, ...patch };
  fs.mkdirSync(sitesDir(), { recursive: true });
  const tmp = siteFile(domain) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, siteFile(domain));
}
/** User: forget the hard blocks so far (the site is not hostile until it blocks again on 2 days). */
export function forgetHostile(domain: string) { patchSite(domain, { forgetAt: new Date().toISOString() }); }

export interface RouteInfo {
  domain: string;
  at: string;
  requests: number;
  robots: { found: boolean; disallowAll?: boolean; agentBans?: string[]; sitemaps?: number };
  ucp: { found: boolean; version?: string; capabilities?: string[]; services?: string[]; transports?: string[] };
  webBotAuth: { keyDirectory: boolean };
  shopify: { found: boolean };
  sitemap: { found: boolean };
  webmcp?: { seen: boolean; at: string };
  skipped: string[];
  errors: string[];
}

export const cachedRoutes = (domain: string): RouteInfo | null => {
  const r = readRaw(domain).routes as RouteInfo | undefined;
  return r && typeof r === 'object' && typeof r.at === 'string' ? r : null;
};

/** Record that a page on this site does or does not expose WebMCP (navigator.modelContext). */
export function noteWebMcp(domain: string, seen: boolean) {
  const cur = cachedRoutes(domain);
  if (cur?.webmcp?.seen === seen && Date.now() - Date.parse(cur.webmcp.at) < CACHE_MS) return;
  patchSite(domain, { routes: { ...(cur ?? { domain, at: new Date(0).toISOString(), requests: 0, robots: { found: false }, ucp: { found: false }, webBotAuth: { keyDirectory: false }, shopify: { found: false }, sitemap: { found: false }, skipped: [], errors: [] }), webmcp: { seen, at: new Date().toISOString() } } });
}

// ---------------------------------------------------------------- fetching

let nextSlot = 0;
async function limiter() { // one request per second across all probes in this process
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + 1000;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}
/** Tests. */
export function _resetLimiter() { nextSlot = 0; }

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/**
 * The default fetcher: node http(s) whose DNS lookup refuses private addresses AT CONNECT TIME (no rebinding window),
 * *.localhost pinned to 127.0.0.1 with the Host header, and the body read only up to MAX_BYTES.
 */
export const safeFetch: Fetcher = (input, init) => new Promise<Response>((resolve, reject) => {
  const u = new URL(input);
  const local = u.hostname === 'localhost' || u.hostname.endsWith('.localhost');
  const mod = u.protocol === 'https:' ? https : http;
  const lookup = (hostname: string, options: dnsCb.LookupOptions | number, cb: (err: Error | null, address: string | dnsCb.LookupAddress[], family?: number) => void) => {
    if (local) { const one = { address: '127.0.0.1', family: 4 }; return (typeof options === 'object' && options.all) ? cb(null, [one]) : cb(null, one.address, 4); }
    dnsCb.lookup(hostname, { all: true }, (err, addrs) => {
      if (err) return cb(err, '', 4);
      const list = addrs as dnsCb.LookupAddress[];
      if (!list.length || list.some((a) => isPrivateIp(a.address))) return cb(new Error('the domain points into a private network'), '', 4);
      if (typeof options === 'object' && options.all) return cb(null, list);
      cb(null, list[0].address, list[0].family);
    });
  };
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> ?? {}) };
  const req = mod.request(u, { method: 'GET', headers, lookup: lookup as never, signal: init.signal ?? undefined, ...(local ? { setHost: true } : {}) }, (res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    res.on('data', (c: Buffer) => {
      if (size >= MAX_BYTES) return;
      chunks.push(c); size += c.length;
      if (size >= MAX_BYTES) res.destroy(); // enough: stop reading
    });
    const done = () => {
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(', ') : String(v));
      const status = res.statusCode ?? 0;
      resolve(new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks).subarray(0, MAX_BYTES), { status: status < 200 ? 502 : status, headers: h }));
    };
    res.on('end', done);
    res.on('close', done); // destroyed after the cap: resolve with what we have (resolve is idempotent)
    res.on('error', () => done());
  });
  req.on('error', reject);
  req.end();
});

/** Refuse hosts that resolve to private networks (the user's own *.localhost apps are allowed: loopback only). */
export async function hostProblem(host: string, lookup: (h: string) => Promise<string[]> = async (h) => (await dns.lookup(h, { all: true })).map((a) => a.address)): Promise<string | null> {
  const h = host.toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(h) || !h.includes('.') && h !== 'localhost') return 'not a domain name';
  if (net.isIP(h)) return 'IP addresses are not probed; use the site\'s domain';
  if (h === 'localhost' || h.endsWith('.localhost')) return null; // loopback: the user's own app / demo shops
  let addrs: string[] = [];
  try { addrs = await lookup(h); } catch { return 'the domain does not resolve'; }
  if (!addrs.length) return 'the domain does not resolve';
  if (addrs.some((a) => isPrivateIp(a))) return 'the domain points into a private network';
  return null;
}

interface Ctx { origin: string; host: string; requests: number; robots: Robots | null; skipped: string[]; errors: string[]; fetcher: Fetcher; hostCheck: (h: string) => Promise<string | null> }

async function get(c: Ctx, p: string, accept: string): Promise<{ status: number; type: string; body: string } | null> {
  if (c.requests >= MAX_REQUESTS) { c.skipped.push(`${p} (request cap)`); return null; }
  if (p !== '/robots.txt' && !robotsAllows(c.robots, p)) { c.skipped.push(`${p} (robots.txt)`); return null; }
  let url = c.origin + p;
  for (let hop = 0; hop < 3; hop++) {
    await limiter();
    c.requests++;
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try {
      const r = await c.fetcher(url, { headers: { 'user-agent': USER_AGENT, accept }, redirect: 'manual', signal: ac.signal, credentials: 'omit' });
      if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
        const next = new URL(r.headers.get('location')!, url);
        // robots.txt may live on another host (RFC 9309 follows redirects); nothing else leaves the site's host
        const crossOk = p === '/robots.txt' && next.protocol === 'https:' && !(await c.hostCheck(next.hostname));
        if (next.host !== c.host && !crossOk) { c.skipped.push(`${p} (redirects to another host)`); return null; }
        url = next.toString();
        if (c.requests >= MAX_REQUESTS) return null;
        continue;
      }
      const buf = Buffer.from(await r.arrayBuffer());
      return { status: r.status, type: r.headers.get('content-type') ?? '', body: buf.subarray(0, MAX_BYTES).toString('utf8') };
    } catch (e) {
      c.errors.push(`${p}: ${(e as Error).name === 'AbortError' ? 'timeout' : (e as Error).message.slice(0, 80)}`);
      return null;
    } finally { clearTimeout(t); }
  }
  return null;
}

const parseJson = (s: string): unknown => { try { return JSON.parse(s); } catch { return undefined; } };

/** What a UCP manifest declares (names only; `{ucp: {version, services, capabilities}}`, ucp.dev 2026-08-25). */
export function ucpSummary(j: Record<string, unknown>): { version?: string; capabilities?: string[]; services?: string[]; transports?: string[] } {
  const u = (j.ucp && typeof j.ucp === 'object' ? j.ucp : j) as Record<string, unknown>;
  const keys = (o: unknown) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o).filter((k) => /^[\w.-]{1,80}$/.test(k)).slice(0, 12) : []);
  const transports = new Set<string>();
  for (const v of Object.values((u.services ?? {}) as Record<string, unknown>))
    for (const e of ([] as unknown[]).concat(v)) { const t = (e as { transport?: unknown })?.transport; if (typeof t === 'string' && t.length < 20) transports.add(t); }
  const version = typeof u.version === 'string' ? u.version.slice(0, 20) : undefined;
  return { ...(version ? { version } : {}), capabilities: keys(u.capabilities), services: keys(u.services), transports: [...transports] };
}

/**
 * Probe a site's cheap structured routes. `retryAfter`: the browser saw a 429 for this site (do not fetch now).
 * Returns the cached result when fresh (unless force).
 */
export async function probeSite(domain: string, opts: { force?: boolean; product?: string; fetcher?: Fetcher; scheme?: 'https' | 'http'; lookup?: (h: string) => Promise<string[]>; retryAfter?: boolean } = {}): Promise<{ routes: RouteInfo; product?: Record<string, unknown>; cached: boolean; error?: string }> {
  const host = domain.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const bareHost = host.replace(/:\d+$/, '');
  const key = SHARED_SUFFIX.test(bareHost) ? bareHost.replace(/^www\./, '') : siteOf(bareHost) ?? bareHost; // shared hosting: one shop per host
  const cached = cachedRoutes(key);
  const fresh = cached && Date.now() - Date.parse(cached.at) < CACHE_MS;
  if (fresh && !opts.force && !opts.product) return { routes: cached!, cached: true };
  const problem = await hostProblem(host.replace(/:\d+$/, ''), opts.lookup);
  if (problem) throw new Error(`Not probed: ${problem}.`);
  if (opts.retryAfter) throw new Error(`Not probed: ${key} asked for a pause (HTTP 429). Try later.`);
  const scheme = opts.scheme ?? (/(^|\.)localhost(:\d+)?$/.test(host) ? 'http' : 'https');
  const c: Ctx = { origin: `${scheme}://${host}`, host, requests: 0, robots: null, skipped: [], errors: [], fetcher: opts.fetcher ?? safeFetch, hostCheck: (h) => hostProblem(h, opts.lookup) };
  let routes: RouteInfo;
  const rob = await get(c, '/robots.txt', 'text/plain'); // always first, also for a product read on a fresh cache
  // RFC 9309: 2xx = rules; 4xx = no rules (allow); 5xx / unreachable = assume complete disallow
  c.robots = rob && rob.status === 200 && !/html/i.test(rob.type) ? parseRobots(rob.body)
    : rob && rob.status >= 400 && rob.status < 500 ? null
    : rob && rob.status >= 200 && rob.status < 300 ? null : parseRobots('User-agent: *\nDisallow: /');
  if (fresh && opts.product) routes = cached!;
  else {
    routes = {
      domain: key, at: new Date().toISOString(), requests: 0,
      robots: { found: !!rob && rob.status === 200 && !!c.robots, ...(c.robots ? { disallowAll: robotsDisallowAll(c.robots), agentBans: agentBans(c.robots), sitemaps: c.robots.sitemaps.length } : {}) },
      ucp: { found: false }, webBotAuth: { keyDirectory: false }, shopify: { found: false }, sitemap: { found: false },
      ...(cached?.webmcp ? { webmcp: cached.webmcp } : {}),
      skipped: [], errors: [],
    };
    if (routes.robots.disallowAll) c.skipped.push('everything else (robots.txt disallows the whole site for us)');
    else {
      const ucp = await get(c, '/.well-known/ucp', 'application/json');
      const uj = ucp && ucp.status === 200 ? parseJson(ucp.body) as Record<string, unknown> | undefined : undefined;
      if (uj && typeof uj === 'object') routes.ucp = { found: true, ...ucpSummary(uj) };
      const wba = await get(c, '/.well-known/http-message-signatures-directory', 'application/http-message-signatures-directory+json, application/json');
      routes.webBotAuth = { keyDirectory: !!wba && wba.status === 200 && Array.isArray((parseJson(wba.body) as { keys?: unknown } | undefined)?.keys) };
      const shop = await get(c, '/products.json?limit=1', 'application/json');
      routes.shopify = { found: !!shop && shop.status === 200 && Array.isArray((parseJson(shop.body) as { products?: unknown } | undefined)?.products) };
      if (!c.robots?.sitemaps.length) {
        const sm = await get(c, '/sitemap.xml', 'application/xml, text/xml');
        routes.sitemap = { found: !!sm && sm.status === 200 && /<(urlset|sitemapindex)\b/i.test(sm.body) };
      } else routes.sitemap = { found: true };
    }
  }
  let product: Record<string, unknown> | undefined;
  if (opts.product && routes.shopify.found) {
    const handle = opts.product.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 120);
    const pr = handle ? await get(c, `/products/${handle}.json`, 'application/json') : null;
    const pj = pr && pr.status === 200 ? (parseJson(pr.body) as { product?: Record<string, any> } | undefined)?.product : undefined;
    if (pj) {
      product = {
        title: String(pj.title ?? '').slice(0, 140), vendor: String(pj.vendor ?? '').slice(0, 60),
        variants: (Array.isArray(pj.variants) ? pj.variants : []).slice(0, 5).map((v: Record<string, unknown>) => ({
          title: String(v.title ?? '').slice(0, 60), price: v.price, ...(typeof v.available === 'boolean' ? { available: v.available } : {}),
        })),
        note: 'Shopify public product JSON. Some shops omit stock; check the page before buying.',
      };
    } else if (handle) c.errors.push(`/products/${handle}.json: not found`);
  } else if (opts.product) c.skipped.push('product (not a Shopify shop)');
  routes.requests = (fresh && opts.product ? cached!.requests : 0) + c.requests;
  routes.skipped = c.skipped.slice(0, 10);
  routes.errors = c.errors.slice(0, 10);
  patchSite(key, { routes });
  return { routes, ...(product ? { product } : {}), cached: false };
}

/** One line for the model: what is cheaper than the page on this site. */
export function routesSummary(r: RouteInfo): string {
  const bits: string[] = [];
  if (r.robots.disallowAll) bits.push('robots.txt disallows automated fetching of the whole site (the browser is still the user\'s own; be light)');
  if (r.robots.agentBans?.length) bits.push(`robots.txt bans these agents: ${r.robots.agentBans.join(', ')}`);
  if (r.shopify.found) bits.push('Shopify shop: site_routes(domain, product=<handle>) reads /products/<handle>.json (price, variants) without loading the page');
  if (r.ucp.found) bits.push(`publishes a UCP manifest${r.ucp.version ? ` v${r.ucp.version}` : ''} (${(r.ucp.capabilities ?? []).join(', ') || 'no capabilities listed'}${r.ucp.transports?.length ? `; transports ${r.ucp.transports.join('/')}` : ''}); logged only, not used yet`);
  if (r.webBotAuth.keyDirectory) bits.push('publishes a Web Bot Auth key directory; logged only');
  if (r.webmcp?.seen) bits.push('pages expose WebMCP tools (navigator.modelContext); logged only');
  if (r.sitemap.found) bits.push('has a sitemap');
  return bits.length ? bits.join('; ') + '.' : 'No cheaper structured route found; use the page (read_product for prices and stock).';
}
