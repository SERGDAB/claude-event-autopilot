// P2 B3: bot walls. Policy: we never solve, click or outsource a
// CAPTCHA, never hide what we are, never switch identity. We notice the wall, hand it to the user in the real window,
// wait, and continue by ourselves when it is gone. Plus per-domain politeness and a small per-site memory.
//
// - detectWall(signals): pure, fixture-tested. Signals come from the browser host (title, html, frames, headers).
// - Hand-off manager: one open hand-off per task; `waitClear()` is what guard.pre awaits before the next browser
//   action. The ask resolves itself (by ask id) when the wall is gone.
// - Politeness: min gap between navigations per domain, 429 Retry-After.
// - Site memory: AUTOPILOT_HOME/sites/<domain>.json (counts and dates, never page content).
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import type { Bus, TaskControl } from './types.js';
import { paths, domainOf } from './config.js';
import { realChromeActive } from './real-chrome.js'; // P2 C4
import { logError } from './log.js'; // P2 C1: structured log

// ---------------------------------------------------------------- detection (pure)

export type WallVendor = 'cloudflare' | 'hcaptcha' | 'recaptcha' | 'datadome' | 'perimeterx' | 'akamai' | 'unknown';
export type WallKind = 'interstitial' | 'captcha' | 'block' | 'widget';
export interface Wall { vendor: WallVendor; kind: WallKind; marker: string }
export interface WallSignals {
  url: string;
  title?: string;
  /** Page HTML (capped by the collector). */
  html?: string;
  /** Child frames: url and whether the frame element is really visible in the viewport (≥40×40). */
  frames?: { url: string; visible: boolean }[];
  /** Main document response status and lower-cased headers, if known. */
  status?: number;
  headers?: Record<string, string>;
}

export const VENDOR_NAME: Record<WallVendor, string> = {
  cloudflare: 'Cloudflare', hcaptcha: 'hCaptcha', recaptcha: 'reCAPTCHA', datadome: 'DataDome',
  perimeterx: 'HUMAN (PerimeterX)', akamai: 'Akamai', unknown: 'bot',
};

// "Verify you are human" and friends, in the languages our users browse in. Only used on short pages.
const GENERIC = new RegExp([
  'verify (that )?you are (a )?human', 'verify you\'re (a )?human', 'are you a robot', 'are you human', 'checking (if the site connection is secure|your browser)',
  'press (&|&amp;|and) hold', 'human verification', 'bot (check|protection)', 'confirm you are (a )?human',
  'bekreft at du er et menneske', 'verifiser at du er et menneske', 'er du et menneske', 'trykk og hold',
  'bekräfta att du är en människa', 'verifiera att du är människa', 'tryck och håll',
  'bekræft at du er et menneske', 'tryk og hold',
  'bestätigen sie, dass sie ein mensch sind', 'sind sie ein mensch', 'drücken und halten',
  'vérifiez que vous êtes humain', 'êtes-vous un robot', 'appuyez et maintenez',
].join('|'), 'i');
// Cloudflare's interstitial title, localized ("Just a moment...", "Et øyeblikk …").
const CF_TITLE = /^(just a moment|et øyeblikk|ett ögonblick|et øjeblik|einen moment|un instant|un momento|één moment)\b|attention required! \| cloudflare/i;

const host = (u: string) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } };
const hostIs = (u: string, d: string) => { const h = host(u); return h === d || h.endsWith('.' + d); };

/** Visible text of an HTML document, roughly (scripts, styles and tags removed, whitespace squeezed). */
export function visibleText(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ').trim();
}

const h1Of = (html: string) => visibleText(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1] ?? '');

/** Is this page a bot wall? Null for normal pages (including ones that merely load a vendor's sensor script). */
export function detectWall(s: WallSignals): Wall | null {
  const html = s.html ?? '';
  const title = (s.title ?? '').trim();
  const frames = s.frames ?? [];
  const hdr = s.headers ?? {};
  const url = s.url ?? '';

  // ---- Cloudflare
  if (/challenge/i.test(hdr['cf-mitigated'] ?? '')) return { vendor: 'cloudflare', kind: 'interstitial', marker: 'cf-mitigated header' };
  if (/window\._cf_chl_opt\b/.test(html) || /<form[^>]+id=["']challenge-form["']/i.test(html) || /id=["']challenge-(running|stage|body-text)["']/i.test(html))
    return { vendor: 'cloudflare', kind: 'interstitial', marker: 'challenge page' };
  if (/cloudflare/i.test(html) && /attention required!/i.test(title) && /you have been blocked/i.test(html))
    return { vendor: 'cloudflare', kind: 'block', marker: 'blocked page' };
  if (CF_TITLE.test(title) && (/cdn-cgi\/challenge-platform/i.test(html) || frames.some((f) => hostIs(f.url, 'challenges.cloudflare.com'))))
    return { vendor: 'cloudflare', kind: 'interstitial', marker: `title "${title.slice(0, 40)}"` };

  // ---- Akamai
  if (/id=["']sec-if-cpt-container["']|\/_sec\/cp_challenge\//i.test(html)) return { vendor: 'akamai', kind: 'interstitial', marker: 'sec-cpt challenge' };
  if (/^access denied$/i.test(title) && /Reference\s*#\d/i.test(html) && /errors\.edgesuite\.net|edgesuite|akamai/i.test(html))
    return { vendor: 'akamai', kind: 'block', marker: 'Access Denied (Reference #)' };

  // ---- HUMAN / PerimeterX: the captcha element, not the sensor script every page loads.
  if (/id=["']px-captcha["']/i.test(html)) return { vendor: 'perimeterx', kind: 'captcha', marker: 'px-captcha (Press & Hold)' };
  if (/access to this page has been denied/i.test(title) && /perimeterx|px-cdn|_pxAppId/i.test(html))
    return { vendor: 'perimeterx', kind: 'captcha', marker: 'PX block page' };

  // ---- DataDome: the captcha frame, not tags.js.
  const dd = frames.find((f) => hostIs(f.url, 'captcha-delivery.com'));
  if (dd) return { vendor: 'datadome', kind: 'captcha', marker: host(dd.url) };
  if (/<iframe[^>]+src=["'][^"']*captcha-delivery\.com/i.test(html)) return { vendor: 'datadome', kind: 'captcha', marker: 'captcha-delivery iframe' };

  // ---- Google "unusual traffic"
  if (hostIs(url, 'google.com') && /\/sorry\//.test(url)) return { vendor: 'recaptcha', kind: 'captcha', marker: 'google.com/sorry' };

  // ---- hCaptcha / reCAPTCHA / Turnstile frames. A visible challenge frame is a wall; a visible checkbox is a widget.
  // Invisible ones (size=invisible, off-screen bframe) are ignored.
  const vis = frames.filter((f) => f.visible && !/[?&#]size=invisible\b/i.test(f.url));
  const hcChallenge = vis.find((f) => hostIs(f.url, 'hcaptcha.com') && /frame=challenge/i.test(f.url));
  if (hcChallenge) return { vendor: 'hcaptcha', kind: 'captcha', marker: 'hCaptcha challenge' };
  const rcChallenge = vis.find((f) => /recaptcha\/(api2|enterprise)\/bframe/i.test(f.url));
  if (rcChallenge) return { vendor: 'recaptcha', kind: 'captcha', marker: 'reCAPTCHA challenge' };
  const turnstile = vis.find((f) => hostIs(f.url, 'challenges.cloudflare.com'));
  const hcBox = vis.find((f) => hostIs(f.url, 'hcaptcha.com'));
  const rcBox = vis.find((f) => /recaptcha\/(api2|enterprise)\/anchor/i.test(f.url));

  // ---- Generic "verify you are human" on a short page (a normal page mentioning "captcha" never matches).
  const text = html ? visibleText(html) : '';
  const headline = `${title} ${h1Of(html)}`;
  if (GENERIC.test(headline) && text.length < 2500) return { vendor: turnstile ? 'cloudflare' : hcBox ? 'hcaptcha' : rcBox ? 'recaptcha' : 'unknown', kind: 'captcha', marker: 'verify-you-are-human page' };
  if ((s.status === 403 || s.status === 429) && text.length < 2500 && GENERIC.test(text)) return { vendor: 'unknown', kind: 'captcha', marker: `HTTP ${s.status} check page` };

  if (turnstile) return { vendor: 'cloudflare', kind: 'widget', marker: 'Turnstile widget' };
  if (hcBox) return { vendor: 'hcaptcha', kind: 'widget', marker: 'hCaptcha checkbox' };
  if (rcBox) return { vendor: 'recaptcha', kind: 'widget', marker: 'reCAPTCHA checkbox' };
  return null;
}

/** Frame hosts worth a visibility check (the collector only measures these). */
export const CAPTCHA_FRAME = /(^|\.)(challenges\.cloudflare\.com|hcaptcha\.com|captcha-delivery\.com|google\.com|recaptcha\.net)$/i;

// ---------------------------------------------------------------- collection (browser)

const lastDoc = new WeakMap<Page, { status: number; headers: Record<string, string> }>();
/** Browser host: remember each page's latest main-document response (status, a few headers). */
export function watchResponses(page: Page) {
  page.on('response', (r) => {
    try {
      if (r.request().resourceType() !== 'document' || r.frame() !== page.mainFrame()) return;
      const h = r.headers();
      const keep: Record<string, string> = {};
      for (const k of ['cf-mitigated', 'retry-after', 'server', 'x-datadome']) if (h[k]) keep[k] = h[k];
      lastDoc.set(page, { status: r.status(), headers: keep });
      if (r.status() === 429) noteRetryAfter(r.url(), h['retry-after']);
    } catch { /* page closing */ }
  });
}

const withTimeout = <T>(p: Promise<T>, ms: number, fallback: T) =>
  Promise.race([p.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), ms))]);

/** Read the signals from a live page. Bounded; never runs a script in the page's own world. */
export async function collectSignals(page: Page, budgetMs = 1200): Promise<WallSignals> {
  const url = page.url();
  const [title, html] = await Promise.all([
    withTimeout(page.title(), budgetMs, ''),
    withTimeout(page.content().then((h) => h.slice(0, 400_000)), budgetMs, ''),
  ]);
  const vp = page.viewportSize() ?? { width: 1280, height: 800 };
  const frames = await withTimeout(Promise.all(page.frames().filter((f) => f !== page.mainFrame()).map(async (f) => {
    const u = f.url();
    if (!CAPTCHA_FRAME.test(host(u))) return { url: u, visible: false };
    const el = await f.frameElement().catch(() => null);
    if (!el) return { url: u, visible: false };
    const [shown, box] = await Promise.all([el.isVisible().catch(() => false), el.boundingBox().catch(() => null)]);
    const inView = !!box && box.width >= 40 && box.height >= 40 && box.x + box.width > 0 && box.y + box.height > 0 && box.x < vp.width && box.y < vp.height;
    return { url: u, visible: shown && inView };
  })), budgetMs, [] as { url: string; visible: boolean }[]);
  const doc = lastDoc.get(page);
  return { url, title, html, frames, ...(doc ? { status: doc.status, headers: doc.headers } : {}) };
}

export async function checkPage(page: Page, budgetMs = 1200): Promise<Wall | null> {
  if (page.isClosed()) return null;
  return detectWall(await collectSignals(page, budgetMs));
}

// ---------------------------------------------------------------- registrable domain (approximate eTLD+1)

const SECOND_LEVEL = /^(co|com|net|org|gov|ac|edu)\.[a-z]{2}$/;
export function siteOf(urlOrHost: string | undefined): string | undefined {
  if (!urlOrHost) return undefined;
  const h = (/^[a-z]+:\/\//i.test(urlOrHost) ? host(urlOrHost) : urlOrHost.toLowerCase()).replace(/^www\./, '');
  if (!h) return undefined;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h === 'localhost') return h;
  const parts = h.split('.');
  if (parts.length <= 2) return h;
  const last2 = parts.slice(-2).join('.');
  if (parts[parts.length - 1] === 'localhost') return last2; // kortkongen.localhost
  return SECOND_LEVEL.test(last2) ? parts.slice(-3).join('.') : last2;
}

// ---------------------------------------------------------------- politeness

const lastNav = new Map<string, number>();
const retryUntil = new Map<string, number>();
const NAV_GAP = () => Math.max(0, Number(process.env.AUTOPILOT_NAV_GAP_MS ?? 1500) || 0);
const MAX_RETRY_WAIT = 60_000;

export function noteRetryAfter(url: string, header: string | undefined) {
  const site = siteOf(url);
  if (!site) return;
  let ms = 30_000;
  if (header) {
    const n = Number(header);
    if (Number.isFinite(n)) ms = n * 1000;
    else { const d = Date.parse(header); if (Number.isFinite(d)) ms = d - Date.now(); }
  }
  retryUntil.set(site, Date.now() + Math.max(1000, Math.min(ms, 3_600_000)));
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (ms <= 0 || signal?.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

/** Before a navigation: wait for the per-domain gap and any Retry-After. Returns a deny reason if the wait is too long. */
export async function politeBeforeNavigate(url: string, signal?: AbortSignal, now = Date.now): Promise<string | null> {
  const site = siteOf(url);
  if (!site) return null;
  const until = retryUntil.get(site) ?? 0;
  if (until > now()) {
    const wait = until - now();
    if (wait > MAX_RETRY_WAIT) return `${site} asked us to slow down (HTTP 429, retry after ${Math.ceil(wait / 1000)} s). Do not retry now; finish_task and say when it can be tried again, or work on another site.`;
    await sleep(wait, signal);
  }
  // P2 F2: reserve this navigation's time slot before sleeping, so parallel tasks on one site are spaced too
  const t0 = now();
  const at = Math.max(t0, (lastNav.get(site) ?? 0) + (navGapHook?.(site) ?? NAV_GAP())); // P2 C4: per-site gap from wall memory
  lastNav.set(site, at);
  if (at > t0) await sleep(at - t0, signal);
  return null;
}

/** P2 C4: per-site navigation gap (ms) from wall memory; undefined = the default. */
let navGapHook: ((site: string) => number | undefined) | null = null;
export function setNavGapHook(f: typeof navGapHook) { navGapHook = f; }

/** Tests. */
export function resetPoliteness() { lastNav.clear(); retryUntil.clear(); }

// ---------------------------------------------------------------- site memory

export interface WallEvent { at: string; vendor: WallVendor; kind: WallKind; resolvedBy: 'auto_cleared' | 'human' | 'timeout' | 'gave_up' | 'blocked' | 'open'; userSeconds?: number }
export interface SiteMemory {
  domain: string;
  walls: number;
  vendors: Partial<Record<WallVendor, number>>;
  lastAt?: string;
  lastVendor?: WallVendor;
  resolvedBy: Partial<Record<WallEvent['resolvedBy'], number>>;
  userSeconds: number;
  events: WallEvent[];
}
const MEMORY_DAYS = 90;
const sitesDir = () => path.join(paths.home, 'sites');
const siteFile = (d: string) => path.join(sitesDir(), `${d.replace(/[^a-z0-9.-]/gi, '_')}.json`);

export function readSite(domain: string): SiteMemory | null {
  try {
    const j = JSON.parse(fs.readFileSync(siteFile(domain), 'utf8')) as SiteMemory;
    return j && typeof j === 'object' && Array.isArray(j.events) ? j : null;
  } catch { return null; }
}

function rebuild(domain: string, events: WallEvent[]): SiteMemory {
  const m: SiteMemory = { domain, walls: 0, vendors: {}, resolvedBy: {}, userSeconds: 0, events };
  for (const e of events) {
    m.walls++;
    m.vendors[e.vendor] = (m.vendors[e.vendor] ?? 0) + 1;
    m.resolvedBy[e.resolvedBy] = (m.resolvedBy[e.resolvedBy] ?? 0) + 1;
    m.userSeconds += e.userSeconds ?? 0;
    m.lastAt = e.at; m.lastVendor = e.vendor;
  }
  return m;
}

/** Append (or update the open) wall event for a domain. Keeps 90 days and at most 50 events. */
export function recordWall(domain: string, ev: WallEvent, replaceOpen = false) {
  try {
    const cutoff = Date.now() - MEMORY_DAYS * 86_400_000;
    let events = (readSite(domain)?.events ?? []).filter((e) => Date.parse(e.at) >= cutoff);
    if (replaceOpen) {
      const i = events.map((e) => e.resolvedBy).lastIndexOf('open');
      if (i >= 0) events.splice(i, 1);
    }
    events = [...events, ev].slice(-50);
    fs.mkdirSync(sitesDir(), { recursive: true });
    const tmp = siteFile(domain) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ ...(readSite(domain) ?? {}), ...rebuild(domain, events) }, null, 2)); // P2 C4: keep other keys (routes, hostile)
    fs.renameSync(tmp, siteFile(domain));
  } catch (e) { logError('walls', 'could not write site memory', (e as Error).message); }
}

/** Task prompt line for a site with walls in the last 30 days, or null. */
export function siteLine(domain: string, now = Date.now()): string | null {
  const m = readSite(domain);
  if (!m) return null;
  const recent = m.events.filter((e) => now - Date.parse(e.at) < 30 * 86_400_000);
  if (!recent.length) return null;
  const blocked = recent.filter((e) => e.kind === 'block').length;
  const byVendor = new Map<WallVendor, number>();
  for (const e of recent) byVendor.set(e.vendor, (byVendor.get(e.vendor) ?? 0) + 1);
  const [vendor, n] = [...byVendor.entries()].sort((a, b) => b[1] - a[1])[0];
  const last = recent[recent.length - 1].at.slice(0, 10);
  const human = recent.filter((e) => e.userSeconds).map((e) => e.userSeconds!).sort((a, b) => a - b);
  const median = human.length ? human[Math.floor(human.length / 2)] : 0;
  return `Site note: ${domain} showed a ${VENDOR_NAME[vendor]} check ${n} time${n === 1 ? '' : 's'} in the last month (last ${last}${median ? `, about ${median} s of the user's time` : ''})` +
    (blocked ? `, and blocked automated access ${blocked} time${blocked === 1 ? '' : 's'}` : '') +
    '. Keep a calm pace: one tab, no repeated reloads. If a check appears, Autopilot hands it to the user; wait for it.';
}

// ---------------------------------------------------------------- hand-off manager

export type HandoffOutcome = 'cleared' | 'timeout' | 'gave_up' | 'cancelled';
interface Handoff { taskId: string; wall: Wall; domain: string; url: string; startedAt: number; asked?: boolean; done: Promise<HandoffOutcome> }
interface WallDeps {
  bus?: Bus;
  /** Resolve an ask by its id (TaskManager.resolveAsk), registered once from index.ts. */
  resolveAsk?: (askId: string, text: string) => boolean;
}
const deps: WallDeps = {};
/** P2 B3: wiring from index.ts / operator.ts. */
export function setWallDeps(d: WallDeps) { Object.assign(deps, d); }

const open = new Map<string, Handoff>(); // by task id
export const POLL_MS = () => Number(process.env.AUTOPILOT_WALL_POLL_MS ?? 2000) || 2000;
const TIMEOUT_MS = () => Number(process.env.AUTOPILOT_WALL_TIMEOUT_MS ?? 10 * 60_000) || 10 * 60_000;
const GRACE_POLL_MS = () => Number(process.env.AUTOPILOT_WALL_GRACE_MS ?? 1500) || 1500;
const CLEAR_COOKIES = /^(cf_clearance|datadome|_px3|_pxvid)$/;
/** Ask ids raised for bot walls (the live view may keep streaming for these; other hand-offs stop frames). */
const wallAsks = new Set<string>();
export const isWallAsk = (askId: string) => wallAsks.has(askId);
const raising = new Set<string>();
/** True while a wall ask is being raised for this task (its id is not known yet). */
export const raisingWallAsk = (taskId: string) => raising.has(taskId);

export const openHandoff = (taskId: string | undefined) => (taskId ? open.get(taskId) : undefined);

async function clearanceCookies(page: Page, site: string): Promise<string> {
  try {
    if (realChromeActive()) return ''; // P2 C4: never read the user's real cookie jar
    const cs = await page.context().cookies();
    // names + expiry only (a fingerprint of "a new clearance arrived"); values are never read into logs
    return cs.filter((c) => CLEAR_COOKIES.test(c.name) && siteOf(c.domain.replace(/^\./, '')) === site)
      .map((c) => `${c.name}@${c.domain}:${c.expires}`).sort().join('|');
  } catch { return ''; }
}

async function restoreWindow(page: Page) {
  try {
    if (realChromeActive()) throw new Error('real Chrome: leave the user\'s window as it is'); // P2 C4
    const cdp = await page.context().newCDPSession(page);
    try {
      const { windowId } = await cdp.send('Browser.getWindowForTarget') as { windowId: number };
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    } finally { await cdp.detach().catch(() => {}); }
  } catch { /* not fatal */ }
  await page.bringToFront().catch(() => {});
}

/**
 * Start a hand-off for this task (idempotent while one is open). Resolves when the wall is gone, the user gives up,
 * the task is cancelled, or after the timeout. The ask is raised and resolved here.
 */
export function startHandoff(ctl: TaskControl, page: Page, wall: Wall): Handoff {
  const taskId = ctl.task.id;
  const existing = open.get(taskId);
  if (existing) return existing;
  const url = page.url();
  const domain = domainOf(url) ?? 'this site';
  const site = siteOf(url) ?? domain;
  const startedAt = Date.now();
  recordWall(site, { at: new Date(startedAt).toISOString(), vendor: wall.vendor, kind: wall.kind, resolvedBy: 'open' });
  const name = wall.vendor === 'unknown' ? 'A bot check' : `A ${VENDOR_NAME[wall.vendor]} check`;
  const question = `${name} is showing on ${domain}. Solve the check in the Autopilot window; I'll continue by myself when it's gone. (Answer "Give up" to stop.)`;

  const h: Handoff = { taskId, wall, domain, url, startedAt, done: null as unknown as Promise<HandoffOutcome> };
  h.done = (async (): Promise<HandoffOutcome> => {
    const baseCookies = await clearanceCookies(page, site);
    let absent = 0;
    let lastUrl = page.url();
    const pollGone = async () => {
      const now = page.isClosed() ? '' : page.url();
      const w = await checkPage(page).catch(() => null);
      const gone = !w || w.kind === 'widget';
      absent = gone && now === lastUrl ? absent + 1 : 0;
      lastUrl = now;
      const cookie = gone && (await clearanceCookies(page, site)) !== baseCookies;
      return absent >= 2 || (cookie && absent >= 1);
    };
    try {
      // Grace: many checks (Cloudflare JS/managed) clear by themselves within a few seconds. Only page the user if
      // the wall is still there after that. guard.pre already holds the next browser action meanwhile.
      for (let i = 0; i < 3; i++) {
        await sleep(GRACE_POLL_MS(), ctl.signal);
        if (ctl.signal.aborted) return 'cancelled';
        if (page.isClosed()) return 'gave_up';
        if (await pollGone()) return 'cleared';
      }
      absent = 0;

      void restoreWindow(page);
      deps.bus?.emit({ t: 'toast', level: 'warn', text: `${name} on ${domain}: solve it in the Autopilot window` });
      let askId: string | undefined;
      let answered: string | undefined;
      // Raise the ask; learn its id from the bus (TaskControl.ask does not return it): the first handoff ask of this
      // task emitted after the call (not matched on text, which redaction may change).
      const raise = (q: string) => new Promise<void>((ready) => {
        const off = deps.bus?.subscribe((e) => {
          if (e.t === 'ask' && e.taskId === taskId && e.kind === 'handoff') { askId = e.id; wallAsks.add(e.id); raising.delete(taskId); off?.(); ready(); }
        });
        raising.add(taskId); h.asked = true;
        void ctl.ask({ question: q, kind: 'handoff', options: ['Give up'] }).then((text) => { answered = text; });
        setTimeout(() => { raising.delete(taskId); off?.(); ready(); }, 1000);
      });
      await raise(question);
      const resolveMine = (text: string) => { if (askId && answered === undefined) deps.resolveAsk?.(askId, text); };
      const deadline = startedAt + TIMEOUT_MS();
      while (true) {
        if (ctl.signal.aborted) return 'cancelled';
        if (page.isClosed()) { resolveMine('page closed'); return 'gave_up'; }
        if (answered !== undefined) {
          const a = answered;
          answered = undefined;
          if (/^\s*(give up|failed|stop|cancel|\(task|i couldn['’]?t|i could not)/i.test(a)) return 'gave_up'; // P2 C4: + the MCP form's "I couldn't do it"
          // "Done" or anything else: check for ourselves; nobody can declare the check solved.
          const still = await checkPage(page).catch(() => null);
          if (!still || still.kind === 'widget') return 'cleared';
          askId = undefined;
          await raise(`The check on ${domain} is still showing. Please finish it in the Autopilot window; I'll continue when it's gone.`);
          continue;
        }
        if (Date.now() > deadline) { resolveMine('timed out'); return 'timeout'; }
        await sleep(POLL_MS(), ctl.signal);
        if (ctl.signal.aborted) return 'cancelled';
        if (await pollGone()) { resolveMine('The check is gone; continuing.'); return 'cleared'; }
      }
    } finally {
      open.delete(taskId);
    }
  })();
  h.done.then((outcome) => {
    const userSeconds = Math.round((Date.now() - startedAt) / 1000);
    const resolvedBy = outcome === 'cleared' ? (h.asked ? 'human' : 'auto_cleared') : outcome === 'timeout' ? 'timeout' : 'gave_up';
    recordWall(site, { at: new Date(startedAt).toISOString(), vendor: wall.vendor, kind: wall.kind, resolvedBy, userSeconds }, true);
    if (outcome === 'cleared') deps.bus?.emit({ t: 'toast', level: 'info', text: `Check on ${domain} is gone; continuing` });
  }, () => {});
  open.set(taskId, h);
  return h;
}

/** Record a hard block (no hand-off: the site said no). */
export function recordBlock(url: string, wall: Wall) {
  const site = siteOf(url);
  if (site) recordWall(site, { at: new Date().toISOString(), vendor: wall.vendor, kind: wall.kind, resolvedBy: 'blocked' });
}

/** What guard.pre returns to the model when a hand-off ended without the wall clearing. */
export function handoffDenial(outcome: HandoffOutcome, domain: string): string {
  if (outcome === 'timeout') return `The bot check on ${domain} was not solved within ${Math.round(TIMEOUT_MS() / 60000)} minutes. Do not try to get around it: finish_task with what you have and say the site's check needs the user.`;
  if (outcome === 'cancelled') return 'The task was cancelled.';
  return `The user stopped at the bot check on ${domain}. Do not try to get around it (no other tab, browser or site trick): finish_task and say the site's check needs the user.`;
}
