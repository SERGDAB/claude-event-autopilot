// P2 E3: isolated browser sessions.
//
// One isolated BrowserContext per agent/subagent session (a hands session, a parallel suite or find worker), so parallel
// agents never share a cookie jar, tabs or a page. Playwright cannot open a second context on the persistent profile
// (`persistentContext.browser()` is null), so sessions live in a separate, non-persistent browser of the same channel
// (Chrome, fallback Edge). Logins are shared READ-ONLY: when the profile's browser is already running, each new session
// gets a copy of the profile's cookies for its own sites (`context.cookies(urls)`, which opens no page). Nothing is ever
// written back to the profile and nothing goes to disk. Without `sites` no cookies are copied.
//
// Cap: at most `max` sessions at once (settings.json `sessions.max`, default 4); acquire past it throws SessionCapError.
// The same id returns the same lease. Idle sessions close after `idleMs`.
//
// Mode (settings.json `sessions.isolate`, env AUTOPILOT_ISOLATE_SESSIONS): 'off' (default: everything shares the
// profile, as before) or 'per-session' (each hands session gets its own context; the Playwright MCP endpoint and replay
// route to it by session id). Default off: a login made inside an isolated session (a hand-off) is not saved to the
// profile.
//
// Hook: server/browser-host.ts asks `sessionContextGetter(id)` (registered here) for MCP clients that send the
// `x-autopilot-session` header; replay asks `sessionContextFor(taskId)`.
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { readSettings } from './config.js';
import { setPinnedSessionCheck, setSessionContextResolver } from './browser-host.js';
import { captureDownloads, incomingDir } from './downloads.js'; // P2 T1

/**
 * P2 T1: the task a session's downloads belong to. A parallel task's attempt (`<taskId cut to 60>.a<n>`) is looked up
 * in beginTaskSession's map first (P2 T1 review: a long task id is cut in the lease id); else the lease id without its
 * attempt suffix (a hands session's lease id is its task id).
 */
export const taskOfLease = (id: string) => {
  for (const [task, key] of taskKeys) if (key === id) return task;
  return id.replace(/\.a\d+$/, '');
};

export class SessionCapError extends Error {
  constructor(public max: number, public holders: string[]) {
    super(`at most ${max} isolated browser sessions run at once (held by ${holders.join(', ')}); finish one first or raise settings.json sessions.max`);
  }
}

export type IsolateMode = 'off' | 'per-session';
export function isolateMode(): IsolateMode {
  const env = process.env.AUTOPILOT_ISOLATE_SESSIONS;
  if (env === 'per-session' || env === '1') return 'per-session';
  if (env === 'off' || env === '0') return 'off';
  return readSettings().sessions?.isolate === 'per-session' ? 'per-session' : 'off';
}
export const sessionCap = () => {
  const n = Number(process.env.AUTOPILOT_SESSIONS_MAX ?? readSettings().sessions?.max ?? 4);
  return Number.isInteger(n) && n >= 1 && n <= 16 ? n : 4;
};

export interface SessionLease {
  id: string;
  context: BrowserContext;
  /** The session's tab (opened on first use). */
  page(): Promise<Page>;
  release(): Promise<void>;
  sites: string[];
  copiedCookies: number;
  headless: boolean;
  createdAt: number;
  lastUsed: number;
}

export interface SessionPoolOptions {
  max?: number | (() => number);
  idleMs?: number;
  /** Start the browser that holds the sessions (default: Chrome, then Edge, non-persistent). */
  launch?: (headless: boolean) => Promise<Browser>;
  /** The persistent profile's context, only if it is already running (never launched for a copy). */
  source?: () => Promise<BrowserContext | null>;
  /** Sessions the idle reaper must never close (e.g. the running hands session, waiting on a hand-off). */
  keep?: (id: string) => boolean;
}

/** Origins worth asking cookies for, per site (cookies() matches by domain, so the scheme/port matter little). */
function urlsFor(site: string): string[] {
  const h = site.replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
  if (!/^[a-z0-9.-]+(:\d+)?$/.test(h)) return [];
  const host = h.replace(/:\d+$/, '');
  return [`https://${h}/`, `http://${h}/`, ...(host.startsWith('www.') ? [] : [`https://www.${host}/`])];
}

export function createSessionPool(o: SessionPoolOptions = {}) {
  const max = () => (typeof o.max === 'function' ? o.max() : o.max ?? sessionCap());
  const idleMs = o.idleMs ?? 15 * 60_000;
  const leases = new Map<string, SessionLease>();
  const pending = new Map<string, Promise<SessionLease>>();
  const browsers = new Map<'headless' | 'headed', Promise<Browser>>();
  let closed = false;

  async function defaultLaunch(headless: boolean): Promise<Browser> {
    const forced = process.env.AUTOPILOT_BROWSER_CHANNEL;
    let last: unknown;
    for (const channel of forced ? [forced] : ['chrome', 'msedge']) {
      try { return await chromium.launch({ ...(channel === 'chromium' ? {} : { channel }), headless, downloadsPath: incomingDir('sessions') }); } catch (e) { last = e; } // P2 T1: + downloadsPath (the cap watch)
    }
    throw new Error(`Could not start Chrome or Edge for an isolated session: ${(last as Error)?.message?.split('\n')[0] ?? last}`);
  }
  function browser(headless: boolean): Promise<Browser> {
    const k = headless ? 'headless' : 'headed';
    let b = browsers.get(k);
    if (!b) {
      b = (o.launch ?? defaultLaunch)(headless);
      b.then((x) => x.on('disconnected', () => { if (browsers.get(k) === b) browsers.delete(k); }), () => browsers.delete(k));
      browsers.set(k, b);
    }
    return b;
  }

  const reaper = setInterval(() => {
    const now = Date.now();
    for (const l of [...leases.values()]) if (now - l.lastUsed > idleMs && !(o.keep?.(l.id))) void l.release();
  }, Math.min(60_000, Math.max(1000, idleMs / 4)));
  reaper.unref?.();

  /** Close the sessions' browsers once no session is left (they are started again on the next acquire). */
  async function closeIdleBrowsers() {
    if (leases.size || pending.size) return;
    const bs = [...browsers.values()];
    browsers.clear();
    for (const b of bs) await b.then((x) => x.close()).catch(() => {});
  }

  // Synchronous up to pending.set: two acquires of the same id share one context (no leaked duplicate).
  function acquire(id: string, opts: { sites?: string[]; headless?: boolean } = {}): Promise<SessionLease> {
    if (closed) return Promise.reject(new Error('session pool closed'));
    if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(id)) return Promise.reject(new Error('bad session id'));
    const inflight = pending.get(id);
    if (inflight) return inflight;
    const have = leases.get(id);
    if (have) { have.lastUsed = Date.now(); return Promise.resolve(have); }
    if (leases.size + pending.size >= max()) return Promise.reject(new SessionCapError(max(), [...leases.keys(), ...pending.keys()]));
    const p = (async () => {
      const headless = opts.headless ?? true;
      const sites = [...new Set((opts.sites ?? []).map((s) => s.toLowerCase()).filter(Boolean))];
      const b = await browser(headless);
      const context = await b.newContext({ viewport: { width: 1280, height: 800 } });
      captureDownloads(context, { owner: () => taskOfLease(id), incoming: incomingDir('sessions') }); // P2 T1: saved for the session's task
      // read-only copy of the profile's logins for these sites (cookies only; never written back, never on disk)
      let copied = 0;
      const urls = sites.flatMap(urlsFor);
      if (urls.length && o.source) {
        const src = await o.source().catch(() => null);
        if (src) {
          const cookies = await src.cookies(urls).catch(() => []);
          if (cookies.length) { await context.addCookies(cookies); copied = cookies.length; }
        }
      }
      let tab: Page | null = null;
      const lease: SessionLease = {
        id, context, sites, copiedCookies: copied, headless, createdAt: Date.now(), lastUsed: Date.now(),
        async page() {
          lease.lastUsed = Date.now();
          if (!tab || tab.isClosed()) tab = context.pages().find((x) => !x.isClosed()) ?? await context.newPage();
          return tab;
        },
        async release() {
          if (leases.get(id) !== lease) return;
          leases.delete(id);
          await context.close().catch(() => {});
          await closeIdleBrowsers();
        },
      };
      context.on('close', () => { if (leases.get(id) === lease) leases.delete(id); });
      leases.set(id, lease);
      return lease;
    })();
    pending.set(id, p);
    const done = () => { if (pending.get(id) === p) pending.delete(id); };
    p.then(done, done);
    return p;
  }

  /** The session's context for the next browser call (touches the lease, so a session in use is never reaped). */
  const touch = (id: string) => { const l = leases.get(id); if (l) l.lastUsed = Date.now(); return l?.context ?? null; };

  return {
    acquire,
    touch,
    get: (id: string) => { const l = leases.get(id); if (l) l.lastUsed = Date.now(); return l ?? null; },
    release: async (id: string) => { await leases.get(id)?.release(); },
    stats: () => ({ max: max(), active: leases.size, sessions: [...leases.values()].map((l) => ({ id: l.id, sites: l.sites, copiedCookies: l.copiedCookies, headless: l.headless, ageMs: Date.now() - l.createdAt })) }),
    async close() {
      closed = true;
      clearInterval(reaper);
      for (const l of [...leases.values()]) await l.release();
      for (const b of browsers.values()) await b.then((x) => x.close()).catch(() => {});
      browsers.clear();
    },
  };
}
export type SessionPool = ReturnType<typeof createSessionPool>;

// ---------- the process-wide pool and the hook ----------

// ---- P2 G1 (B4): isolation and "your real Chrome" do not mix. The cookie source would be the user's own Chrome
// (consent says Autopilot's code never reads its cookies), and the C4 checks would judge the wrong browser's tab.
export const REAL_CHROME_NO_ISOLATION = 'Isolated sessions are off while Autopilot uses your real Chrome (settings.json sessions.isolate needs Autopilot\'s own window). Turn one of them off: `autopilot browser use-own`, or set sessions.isolate to "off".';
let realChromeProbe: (() => boolean | Promise<boolean>) | null = null;
/** Tests: replace the real-Chrome probe. */
export function setRealChromeProbe(f: (() => boolean | Promise<boolean>) | null) { realChromeProbe = f; }
async function realChromeOn(): Promise<boolean> {
  try {
    if (realChromeProbe) return await realChromeProbe();
    const rc = await import('./real-chrome.js');
    return rc.realChromeConsented();
  } catch { return true; } // cannot tell: treat as on (no cookie copy, no isolation)
}
/** Where isolated sessions copy logins from: the profile's context if it is already running, never the real Chrome. */
export async function profileCookieSource(): Promise<BrowserContext | null> {
  if (await realChromeOn()) return null; // never copy cookies out of the user's real Chrome
  const m = await import('./browser-host.js');
  if (!m.browserHostLaunched()) return null;
  const ctx = await m.getBrowserHost().context();
  return (await realChromeOn()) ? null : ctx; // attached meanwhile
}
// ---- end P2 G1

let pool: SessionPool | null = null;
/** The daemon's pool: logins copied from the browser host's profile when that browser is already running. */
export function sessionPool(): SessionPool {
  if (!pool) {
    pool = createSessionPool({
      source: profileCookieSource, // P2 G1 (B4): null in real-Chrome mode
      keep: (id) => id === current || pinned.has(id), // the running hands session (may wait on a long hand-off); P2 F2: + running operator tasks
    });
  }
  return pool;
}
/** Tests: use another pool (e.g. with a fake source). */
export function setSessionPool(p: SessionPool | null) { pool = p; }

/** The isolated context of a session (task id), or null (then the shared profile is used). Sync, cheap. */
export function sessionContextFor(id: string | undefined): BrowserContext | null {
  if (!id || !pool) return null;
  return pool.touch(taskKeys.get(id) ?? id); // P2 F2: a task id maps to its attempt's lease
}

/** True while `id` is the running isolated session: its browser calls must never fall back to the shared profile. */
export const isIsolated = (id: string | undefined) => !!id && (id === current || taskKeys.has(id) || pinned.has(id) || wasIsolated.has(id)); // P2 F2: + operator tasks (also after their end: a late call never falls back to the profile)

/** The context for `id`'s browser work: its isolated context; throws if it is isolated but its context is gone. */
export function isolatedOrNull(id: string | undefined): BrowserContext | null {
  const ctx = sessionContextFor(id);
  if (!ctx && isIsolated(id)) throw new Error('the isolated browser session was closed; start the task again');
  return ctx;
}

/** The session id of the hands session running now (one at a time today), for the browser port's header. */
let current: string | null = null;

// ---------- P2 F2: isolated sessions of parallel operator tasks ----------
/** task id -> lease id of its current attempt (`<taskId>.a<n>`: a requeued task never reuses a closing lease). */
const taskKeys = new Map<string, string>();
/** Lease ids of running tasks: never reaped while the task waits for the user. */
const pinned = new Set<string>();
let attemptSeq = 0;
/** Task ids that ran isolated (bounded): a late browser call after the end fails instead of using the profile. */
const wasIsolated = new Set<string>();
/** Is this lease id (or task id) a running operator task's session? browser-host never evicts its MCP connection. */
export const isPinnedSession = (id: string) => pinned.has(id) || pinned.has(taskKeys.get(id) ?? '');

/**
 * P2 F2: open the isolated, headless session of a parallel operator task. Cookies: only for `sites` (find passes
 * none). Waits up to `waitMs` when the cap is reached (a hands session holds a lease), then throws. Returns the lease
 * id the Playwright MCP header must name.
 */
export async function beginTaskSession(taskId: string, sites: string[], o: { waitMs?: number; signal?: AbortSignal } = {}): Promise<string> {
  const key = `${taskId.slice(0, 60)}.a${++attemptSeq}`; // acquire() ids: [A-Za-z0-9_.:-]
  const until = Date.now() + (o.waitMs ?? 30_000);
  for (;;) {
    try {
      await sessionPool().acquire(key, { sites, headless: true });
      break;
    } catch (e) {
      if (!(e instanceof SessionCapError) || Date.now() > until || o.signal?.aborted) throw e;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  if (o.signal?.aborted) { await pool?.release(key).catch(() => {}); throw new Error('task cancelled'); }
  taskKeys.set(taskId, key);
  pinned.add(key);
  wasIsolated.add(taskId);
  while (wasIsolated.size > 500) wasIsolated.delete(wasIsolated.values().next().value!);
  return key;
}
/** P2 F2: the task ended: close its session (the next attempt gets a new one). */
export async function endTaskSession(taskId: string, key?: string) {
  const k = key ?? taskKeys.get(taskId);
  if (!k) return;
  if (taskKeys.get(taskId) === k) taskKeys.delete(taskId);
  pinned.delete(k);
  await pool?.release(k).catch(() => {});
}
/** P2 F2: this attempt of the task runs on the shared profile (it was isolated before a requeue). */
export const forgetIsolated = (taskId: string) => { wasIsolated.delete(taskId); };
/** P2 F2: the session lease id of a task (for tests and the cockpit). */
export const taskSessionKey = (taskId: string) => taskKeys.get(taskId) ?? null;
export const currentSession = () => current;

/**
 * Hands mode: open the isolated session of a hands task when isolation is on (headed, so the user can take a hand-off
 * in that window). Returns the session id, or null when the shared profile is used.
 */
export async function beginIsolated(taskId: string, sites: string[]): Promise<string | null> {
  if (isolateMode() !== 'per-session') return null;
  if (await realChromeOn()) throw new Error(REAL_CHROME_NO_ISOLATION); // P2 G1 (B4)
  await sessionPool().acquire(taskId, { sites, headless: false });
  current = taskId;
  return taskId;
}
export async function endIsolated(taskId: string) {
  if (current === taskId) current = null;
  await pool?.release(taskId).catch(() => {});
}

setPinnedSessionCheck((id) => isPinnedSession(id) || id === current); // P2 F2

// Register the resolver with the browser host: MCP clients sending x-autopilot-session get their session's context.
// The getter looks the context up on every call, which also keeps the lease from being reaped while it is used.
setSessionContextResolver((id) => {
  if (!sessionContextFor(id)) return null;
  return async () => {
    const ctx = sessionContextFor(id);
    if (!ctx) throw new Error('the isolated browser session was closed');
    return ctx;
  };
});
