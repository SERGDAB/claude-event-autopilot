// P2 (Phase 0): the browser host. One Playwright persistent context on our own profile (paths.browserProfile), in the
// user's Chrome (fallback Edge), headed. It outlives operator sessions: every task's fresh SDK session reconnects to the
// same window.
//
// The operator's Playwright MCP tools are served from THAT context over localhost streamable HTTP with a bearer token,
// using @playwright/mcp's programmatic API `createConnection(config, contextGetter)` (one MCP Server per client
// session; all share our context). Replay and hands-mode tools get the same BrowserContext through context()/page().
// No second client, no CDP port (a Phase 0 decision).
//
// P2 B3 (owner): CDP screencast frames for the cockpit (no model screenshots; the CDP session runs over Playwright's
// own pipe), the "active page" (the tab the operator is on), card-context frame suppression, main-document response
// watching for the wall detector and 429s, and the orphaned-browser profile-lock fix.
import fs from 'node:fs'; // P2 T1
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { chromium, type BrowserContext, type CDPSession, type Dialog, type Page } from 'playwright-core';
import * as pwmcp from '@playwright/mcp';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpHttpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type { BrowserHost, Bus, Redactor } from './types.js';
import type { FrameStream } from './frames.js';
import { paths } from './config.js';
import { BROWSER_OUT_DIR } from './wallet.js';
import { watchResponses } from './walls.js'; // P2 B3
import { attachRealChrome, consentState, detachRealChrome, isOwnedPage, markUserDetached, noteFallback, notifyRealChrome, realChromeActive, RealChromeUserDetached, touchRealChrome } from './real-chrome.js'; // P2 C4
import { captureDownloads, incomingDir, profileTaskId } from './downloads.js'; // P2 T1: downloads saved per task (not in real Chrome)

/** The operator's MCP server name. Must contain "playwright": gate/vault/wallet classify browser tools by it. */
export const PLAYWRIGHT_SERVER = 'playwright';

const VIEWPORT = { width: 1280, height: 800 };
const log = (...a: unknown[]) => { if (process.env.AUTOPILOT_DEBUG) console.error('[browser-host]', ...a); };

// @playwright/mcp is CommonJS (`module.exports = { createConnection }`); take it from either interop shape.
type CreateConnection = (config?: Record<string, unknown>, contextGetter?: () => Promise<BrowserContext>) =>
  Promise<{ connect(t: unknown): Promise<void>; close(): Promise<void> }>;
const createConnection: CreateConnection =
  ((pwmcp as unknown as { default?: { createConnection?: CreateConnection } }).default?.createConnection
    ?? (pwmcp as unknown as { createConnection: CreateConnection }).createConnection);

/** Channels to try, in order. AUTOPILOT_BROWSER_CHANNEL=msedge|chrome|chromium forces one. */
function channels(): string[] {
  const forced = process.env.AUTOPILOT_BROWSER_CHANNEL;
  if (forced) return [forced];
  return ['chrome', 'msedge'];
}

// ---------------------------------------------------------------- P2 B3: screencast + card context

/** Where screencast frames go (the operator's frame stream). */
export interface FrameSink {
  /** A JPEG frame (base64) of the active page. */
  push(jpegBase64: string, domain?: string): void;
  /** True while frames must not be shown (wallet hidden mode, payment hand-off). Checked for every frame. */
  suppress(): boolean;
  /** Drop any pending/latest frame (called the moment frames become suppressed). */
  clear(): void;
}

export const SCREENCAST = {
  /** Minimum ms between frames (late ack: Chrome sends the next frame only after the ack). ~3 fps. */
  frameMs: Number(process.env.AUTOPILOT_SCREENCAST_MS ?? 333) || 333,
  quality: 50, maxWidth: 960, maxHeight: 600,
  /** Keep streaming this long after the last browser action when no task is running (hands mode). */
  idleMs: 30_000,
  /** Card context stays on this long after the last card field / payment frame was seen. */
  cardStickyMs: 5_000,
  checkMs: 700,
};

/** Payment-provider and 3-D Secure frame hosts: pages showing them never stream. Over-matching only costs frames. */
export const PAYMENT_FRAME = /(^|\.)(stripe\.com|stripe\.network|adyen\.com|adyenpayments\.com|braintreegateway\.com|braintree-api\.com|checkout\.com|paypal\.com|klarna\.com|klarnaservices\.com|klarnacdn\.net|dibspayment\.eu|nets\.eu|vipps\.no|mollie\.com|worldpay\.com|paymentiq\.io|bambora\.com|swedbankpay\.com|nexi\.(no|se|dk|it)|squareup\.com|recurly\.com|chargebee\.com)$|^pay\.|^payments?[.-]|^checkout\.|3ds|threeds|(^|\.)acs[.-]/i;
export const CARD_INPUT = [
  'input[autocomplete^="cc-"]', 'input[name*="cardnumber" i]', 'input[name*="card_number" i]', 'input[name*="card-number" i]',
  'input[id*="cardnumber" i]', 'input[id*="card-number" i]', 'input[name*="cvc" i]', 'input[name*="cvv" i]', 'input[id*="cvc" i]',
  'input[id*="cvv" i]', 'input[data-fieldtype^="encrypted" i]', 'input[name="kortnummer" i]',
].join(', ');
const hostOf = (u: string) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } };
const domainOfUrl = (u: string) => { const h = hostOf(u); return h ? h.replace(/^www\./, '') : undefined; };
export const isPaymentFrameUrl = (u: string) => { const h = hostOf(u); return !!h && PAYMENT_FRAME.test(h); };

// ---------------------------------------------------------------- P2 B3: orphaned browser on our profile

const normDir = (d: string) => path.resolve(d.replace(/^["']|["']$/g, '')).replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
/** The --user-data-dir of a browser command line, or undefined. */
export function userDataDirOf(cmd: string): string | undefined {
  const m = /--user-data-dir=(?:"([^"]+)"|(\S+))/i.exec(cmd);
  return m ? (m[1] ?? m[2]) : undefined;
}
/** Browser main processes (not --type= children) using exactly `profileDir` whose parent is gone. Pure. */
export function orphansOf(procs: { pid: number; ppid: number; cmd: string }[], profileDir: string, alive: (pid: number) => boolean): number[] {
  const want = normDir(profileDir);
  return procs.filter((p) => {
    if (!p.cmd || /\s--type=/.test(p.cmd)) return false;
    const d = userDataDirOf(p.cmd);
    return !!d && normDir(d) === want && !alive(p.ppid);
  }).map((p) => p.pid);
}
const pidAlive = (pid: number) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
const run = (cmd: string, args: string[]) => new Promise<string>((resolve) =>
  execFile(cmd, args, { windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }, (_e, out) => resolve(String(out ?? ''))));

async function listBrowsers(): Promise<{ pid: number; ppid: number; cmd: string }[]> {
  if (process.platform === 'win32') {
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' OR Name='msedge.exe' OR Name='chromium.exe'\" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress"]);
    try {
      const j = JSON.parse(out || '[]');
      return ([] as any[]).concat(j).map((p) => ({ pid: Number(p.ProcessId), ppid: Number(p.ParentProcessId), cmd: String(p.CommandLine ?? '') }));
    } catch { return []; }
  }
  const out = await run('ps', ['-eo', 'pid=,ppid=,args=']);
  return out.split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] })).filter((p) => /chrom|msedge/i.test(p.cmd));
}

/**
 * Kill orphaned browsers holding our profile: main processes whose --user-data-dir equals ours exactly and whose parent
 * process has exited. Browsers on any other profile (the user's own) and ones with a live parent are never touched.
 */
export async function killOrphanedProfileBrowsers(profileDir: string): Promise<number[]> {
  const pids = orphansOf(await listBrowsers(), profileDir, pidAlive);
  for (const pid of pids) {
    if (process.platform === 'win32') await run('taskkill', ['/PID', String(pid), '/T', '/F']);
    else { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
  }
  if (pids.length) await new Promise((r) => setTimeout(r, 1500));
  return pids;
}
export const PROFILE_LOCKED = /ProcessSingleton|profile.*(in use|locked)|user data directory is already in use|SingletonLock|exitCode=21/i;

export function createBrowserHost(opts: { profileDir?: string; outputDir?: string } = {}): BrowserHost & {
  /** Start the MCP HTTP endpoint (does not launch the browser). Idempotent. */
  start(): Promise<void>;
  /** True once the browser has been launched (and not closed). */
  launched(): boolean;
  /** P2 B3: the tab the operator is on (newest opened / last navigated / matched by noteUrl), or null. */
  activePage(): Page | null;
  /** P2 M5 (WAVE-M S1): the newest JavaScript dialog a page opened (type, message, when), for the dialog gate. */
  lastDialog(): { type: string; message: string; at: number } | null;
  /** P2 B3: a tool result said the current page is `url`: make the open page with that URL the active one. */
  noteUrl(url: string): void;
  /** P2 B3: stream screencast frames of the active page into `sink` (null stops). */
  setFrameSink(sink: FrameSink | null): void;
  /** P2 B3: a task is running (stream) or not (stream only for idleMs after the last touch()). */
  setTaskActive(on: boolean): void;
  /** P2 B3: a browser action happened (keeps the screencast alive outside tasks). */
  touch(): void;
  /** P2 B3: true while the active page shows card fields or a payment/3-D Secure frame (sticky for a few seconds). */
  cardContext(): boolean;
  /** P2 C4: disconnect from the user's real Chrome (no-op in own-window mode). */
  detachReal(): Promise<boolean>;
  /** P2 C4: true while attached to the user's real Chrome. */
  realChrome(): boolean;
} {
  const profileDir = opts.profileDir ?? paths.browserProfile;
  const outputDir = opts.outputDir ?? BROWSER_OUT_DIR();
  const token = randomBytes(32).toString('hex');
  const tokenHash = createHash('sha256').update(token).digest();
  let ctxPromise: Promise<BrowserContext> | null = null;
  let ctx: BrowserContext | null = null;
  let server: http.Server | null = null;
  let starting: Promise<void> | null = null;
  let port = 0;
  let closed = false;
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; close: () => Promise<void>; iso?: string; used?: number }>(); // P2 F2: + iso, used (LRU)
  const dialogs = new Set<Dialog>();
  let lastDlg: { type: string; message: string; at: number } | null = null; // P2 M5

  // P2 B3: active page, screencast and card-context state
  let active: Page | null = null;
  let sink: FrameSink | null = null;
  let taskActive = false;
  let lastTouch = 0;
  let cardSeenAt = 0;
  let cast: { page: Page; cdp: CDPSession; stopped: boolean } | null = null;
  let castStarting = false;
  let ticker: NodeJS.Timeout | null = null;
  let checking = false;
  let lastCheckAt = 0;

  let realRaw: BrowserContext | null = null; // P2 C4: the unscoped context while attached to the user's Chrome
  const setActive = (p: Page) => { if (!p.isClosed() && isOwnedPage(p)) { active = p; void syncCast(); } }; // P2 C4: never a user tab
  const markCard = () => {
    cardSeenAt = Date.now();
    sink?.clear();
    if (cast) void stopCast();
  };
  const cardNow = () => Date.now() - cardSeenAt < SCREENCAST.cardStickyMs;
  const blocked = () => cardNow() || !!sink?.suppress();

  function watchPage(p: Page) {
    p.on('dialog', (d) => { dialogs.add(d); lastDlg = { type: d.type(), message: d.message().slice(0, 500), at: Date.now() }; }); // P2 M5: + lastDlg
    watchResponses(p); // P2 B3
    p.on('framenavigated', (f) => {
      if (f === p.mainFrame()) {
        if (isPaymentFrameUrl(f.url())) markCard(); // full-page payment / 3-D Secure / wallet popups
        if (p !== active) setActive(p); // the operator navigates the tab it is on
      } else if (p === active && isPaymentFrameUrl(f.url())) markCard();
    });
    p.on('frameattached', (f) => { if (p === active && isPaymentFrameUrl(f.url())) markCard(); });
    p.on('close', () => { if (active === p) { active = ctx?.pages().filter((x) => !x.isClosed()).at(-1) ?? null; void syncCast(); } });
    setActive(p); // a new tab or popup is where the action is
  }

  async function stopCast() {
    const c = cast;
    cast = null;
    if (!c || c.stopped) return;
    c.stopped = true;
    await c.cdp.send('Page.stopScreencast').catch(() => {});
    await c.cdp.detach().catch(() => {});
  }

  const wanted = () => !!sink && !!ctx && !!active && !active.isClosed()
    && (taskActive || Date.now() - lastTouch < SCREENCAST.idleMs) && !blocked();

  async function syncCast() {
    if (castStarting) return;
    if (!wanted()) { if (cast) await stopCast(); return; }
    if (cast && cast.page === active) return;
    castStarting = true;
    try {
      await stopCast();
      // never start streaming on a stale card check (e.g. hands mode waking up after the idle window)
      if (Date.now() - lastCheckAt > SCREENCAST.checkMs) await checkCards();
      if (Date.now() - lastCheckAt > SCREENCAST.checkMs * 2 || !wanted()) return;
      const page = active!;
      const cdp = await page.context().newCDPSession(page);
      const c = { page, cdp, stopped: false };
      let nextAt = 0;
      cdp.on('Page.screencastFrame', (f: { data: string; sessionId: number }) => {
        if (c.stopped) return;
        if (blocked()) { sink?.clear(); void stopCast(); return; }
        sink?.push(f.data, domainOfUrl(page.url()));
        // Late ack = rate limit: Chrome captures and encodes the next frame only after this.
        const wait = Math.max(0, nextAt - Date.now());
        nextAt = Date.now() + wait + SCREENCAST.frameMs;
        setTimeout(() => { if (!c.stopped) cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {}); }, wait + SCREENCAST.frameMs);
      });
      cast = c;
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: SCREENCAST.quality, maxWidth: SCREENCAST.maxWidth, maxHeight: SCREENCAST.maxHeight, everyNthFrame: 1 });
      log('screencast on', page.url());
    } catch (e) {
      log('screencast failed', (e as Error).message);
      if (cast) await stopCast();
    } finally {
      castStarting = false;
    }
  }

  /** Card fields / payment frames on the active page (all its frames, visible inputs only). Utility world, no page script. */
  async function checkCards() {
    if (checking || !active || active.isClosed()) return;
    checking = true;
    try {
      const page = active;
      const all = page.frames();
      // URL check over every frame (cheap); the main page itself may be a payment / 3-D Secure page
      if (all.some((f) => isPaymentFrameUrl(f.url()))) { markCard(); return; }
      // input counts: main frame first, then real child frames, capped
      const frames = [page.mainFrame(), ...all.filter((f) => f !== page.mainFrame() && !/^about:/.test(f.url()))].slice(0, 16);
      const counts = await Promise.all(frames.map((f) =>
        Promise.race([f.locator(CARD_INPUT).filter({ visible: true }).count().catch(() => 0), new Promise<number>((r) => setTimeout(() => r(0), 600))])));
      if (counts.some((n) => n > 0)) markCard();
    } finally { checking = false; lastCheckAt = Date.now(); }
  }

  function startTicker() {
    if (ticker) return;
    ticker = setInterval(() => {
      if (!sink || !ctx) return;
      if (sink.suppress()) { sink.clear(); if (cast) void stopCast(); }
      if (!taskActive && Date.now() - lastTouch > SCREENCAST.idleMs) { if (cast) void stopCast(); return; }
      void checkCards().then(() => syncCast());
    }, SCREENCAST.checkMs);
    ticker.unref?.();
  }

  async function launch(): Promise<BrowserContext> {
    // P2 C4: real Chrome mode (consented with the PIN): attach through the Playwright Extension; any problem falls back
    // to Autopilot's own window with a message. Never launches, kills or closes the user's browser.
    if (consentState().ok) {
      try {
        const rc = await attachRealChrome({ onIdle: () => void detachReal(), log });
        realRaw = rc.raw;
        watchPage(rc.firstPage);
        rc.raw.on('page', (p) => { if (isOwnedPage(p)) watchPage(p); });
        rc.raw.browser()?.once('disconnected', () => {
          if (realRaw !== rc.raw) return; // we detached on purpose
          realRaw = null; ctx = null; ctxPromise = null; active = null; void stopCast();
          markUserDetached(); // the user cancelled: no reconnect and no silent fallback until the next task
          for (const s of sessions.values()) void s.close().catch(() => {});
          sessions.clear();
          notifyRealChrome('Disconnected from your Chrome. Autopilot stops using the browser for this task; start it again to reconnect.', 'warn');
        });
        ctx = rc.context;
        if (sink) startTicker();
        void syncCast();
        notifyRealChrome('Autopilot is connected to your Chrome. It works only in its own tabs (the Autopilot group).');
        return rc.context;
      } catch (e) {
        if (e instanceof RealChromeUserDetached) throw e; // P2 C4: the user said stop: no fallback window
        const why = (e as Error).message;
        noteFallback(why);
        log('real chrome not used:', why);
        notifyRealChrome(`Real Chrome not attached (${why}); using Autopilot's own window.`, 'warn');
      }
    }
    let lastErr: unknown;
    let killedOrphans = false; // P2 B3: profile locked by an orphaned browser of ours: kill it and retry once
    const incoming = incomingDir('profile'); // P2 T1: running downloads land where the 25 MB cap watch sees them
    try { fs.mkdirSync(incoming, { recursive: true }); } catch { /* Playwright creates it too */ }
    for (const channel of channels()) {
      try {
        const opts = { ...(channel === 'chromium' ? {} : { channel }), headless: false, viewport: VIEWPORT, downloadsPath: incoming }; // P2 T1: + downloadsPath
        const c = await chromium.launchPersistentContext(profileDir, opts).catch(async (e: Error) => {
          if (killedOrphans || !PROFILE_LOCKED.test(e.message)) throw e;
          killedOrphans = true;
          const pids = await killOrphanedProfileBrowsers(profileDir);
          log(`profile locked; killed orphaned browser pids [${pids.join(', ')}]`);
          if (!pids.length) throw new Error(`The Autopilot browser profile (${profileDir}) is in use by another running browser. Close that window and retry. (${e.message.split('\n')[0]})`);
          return chromium.launchPersistentContext(profileDir, opts);
        });
        log(`launched ${channel} on ${profileDir}`);
        captureDownloads(c, { owner: profileTaskId, incoming }); // P2 T1: AUTOPILOT_HOME/downloads/<task>/, run events
        for (const p of c.pages()) watchPage(p);
        c.on('page', watchPage);
        c.once('close', () => { if (ctx === c) { ctx = null; ctxPromise = null; } dialogs.clear(); active = null; void stopCast(); });
        ctx = c;
        if (sink) startTicker(); // P2 B3
        void syncCast();
        return c;
      } catch (e) {
        lastErr = e;
        log(`channel ${channel} failed: ${(e as Error).message.split('\n')[0]}`);
      }
    }
    throw new Error(`Could not start Chrome or Edge for the Autopilot browser: ${(lastErr as Error)?.message?.split('\n')[0] ?? lastErr}`);
  }

  function context(): Promise<BrowserContext> {
    if (closed) return Promise.reject(new Error('browser host closed'));
    touchRealChrome(); // P2 C4
    if (!ctxPromise) {
      ctxPromise = launch();
      ctxPromise.catch(() => { ctxPromise = null; });
    }
    return ctxPromise;
  }

  /** P2 C4: disconnect from the user's Chrome (it and its tabs stay open). The next context() attaches again. */
  async function detachReal(): Promise<boolean> {
    if (!realRaw) return false;
    realRaw = null; ctx = null; ctxPromise = null; active = null;
    await stopCast();
    for (const s of sessions.values()) await s.close().catch(() => {}); // Playwright MCP sessions held the old context
    sessions.clear();
    return detachRealChrome();
  }

  async function page(): Promise<Page> {
    const c = await context();
    if (active && !active.isClosed() && active.context() === (realRaw ?? c)) return active; // P2 B3: the tab the operator is on (P2 C4: raw ctx)
    return c.pages().find((p) => !p.isClosed()) ?? c.newPage();
  }

  /** Playwright MCP config: same output dir the wallet sweeps; browser_close refused (the context is shared). */
  const mcpServerConfig = () => ({
    outputDir,
    sharedBrowserContext: true,
    browser: { isolated: false },
  });

  const authOk = (h: string | undefined) => {
    const m = /^Bearer\s+(.+)$/i.exec(h ?? '');
    return !!m && timingSafeEqual(createHash('sha256').update(m[1].trim()).digest(), tokenHash);
  };

  async function onRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    try {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      // Host check (DNS rebinding) + bearer token: only our own operator child can drive the browser.
      const host = String(req.headers.host ?? '');
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) { res.statusCode = 403; res.end('forbidden'); return; }
      if (u.pathname !== '/mcp') { res.statusCode = 404; res.end('not found'); return; }
      if (!authOk(req.headers.authorization)) { res.statusCode = 401; res.end('unauthorized'); return; }
      const sid = req.headers['mcp-session-id'];
      if (typeof sid === 'string' && sid) {
        const s = sessions.get(sid);
        if (!s) { res.statusCode = 404; res.end('Session not found'); return; }
        s.used = Date.now(); // P2 F2
        await s.transport.handleRequest(req, res);
        return;
      }
      if (req.method !== 'POST') { res.statusCode = 400; res.end('Invalid request'); return; }
      // New client session (one per operator SDK session): its own MCP Server over our shared context.
      // P2 E3 (hook): a client naming an isolated session (server/sessions.ts) gets that session's context instead.
      const iso = req.headers['x-autopilot-session'];
      const isoGetter = typeof iso === 'string' ? sessionResolver?.(iso) ?? null : null;
      if (typeof iso === 'string' && !isoGetter) { res.statusCode = 409; res.end('no such isolated session'); return; }
      const mcp = await createConnection(mcpServerConfig(), isoGetter ?? context);
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          // An operator child that exits doesn't always DELETE its session; keep a few and close the rest.
          // P2 F2: several tasks run at once: evict the least recently used one, never a running task's isolated session.
          while (sessions.size >= 16) {
            const victims = [...sessions.entries()].filter(([, v]) => !(v.iso && pinnedSession?.(v.iso)))
              .sort((a, b) => (a[1].used ?? 0) - (b[1].used ?? 0));
            const victim = victims[0] ?? sessions.entries().next().value!;
            sessions.delete(victim[0]);
            void victim[1].close().catch(() => {});
          }
          sessions.set(id, { transport, close: () => mcp.close(), ...(typeof iso === 'string' ? { iso } : {}), used: Date.now() });
          log('mcp session', id);
        },
      });
      transport.onclose = () => {
        const id = transport.sessionId;
        if (id && sessions.delete(id)) { log('mcp session closed', id); void mcp.close().catch(() => {}); }
      };
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      log('request failed', e);
      if (!res.headersSent) { res.statusCode = 500; res.end('error'); }
    }
  }

  async function start(): Promise<void> {
    if (server) return;
    if (starting) return starting;
    starting = new Promise<void>((resolve, reject) => {
      const s = http.createServer((req, res) => { void onRequest(req, res); });
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        port = (s.address() as { port: number }).port;
        server = s;
        log(`playwright mcp on http://127.0.0.1:${port}/mcp`);
        resolve();
      });
    });
    try { await starting; } finally { starting = null; }
  }

  return {
    start,
    launched: () => !!ctx,
    // ---- P2 B3
    activePage: () => (active && !active.isClosed() ? active : null),
    lastDialog: () => lastDlg, // P2 M5
    noteUrl(url: string) {
      if (!ctx || !url) return;
      if (active && !active.isClosed() && active.url() === url) return;
      const p = ctx.pages().filter((x) => !x.isClosed() && x.url() === url).at(-1);
      if (p) setActive(p);
    },
    setFrameSink(s2: FrameSink | null) {
      sink = s2;
      if (!s2) { if (ticker) { clearInterval(ticker); ticker = null; } void stopCast(); return; }
      if (ctx) startTicker();
    },
    setTaskActive(on: boolean) { taskActive = on; if (on) lastTouch = Date.now(); void syncCast(); },
    touch() { lastTouch = Date.now(); touchRealChrome(); void syncCast(); }, // P2 C4: touch resets the real-Chrome idle detach
    detachReal, // P2 C4
    realChrome: () => !!realRaw, // P2 C4
    cardContext: () => cardNow(),
    context,
    page,
    mcpConfig(): McpHttpServerConfig {
      if (!server) throw new Error('browser host not started (await start() first)');
      return { type: 'http', url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${token}` } };
    },
    async interrupt() {
      if (!ctx) return;
      for (const d of [...dialogs]) { dialogs.delete(d); await d.dismiss().catch(() => {}); }
      await Promise.all(ctx.pages().map((p) =>
        Promise.race([p.evaluate(() => window.stop()).catch(() => {}), new Promise((r) => setTimeout(r, 1000))])));
    },
    async close() {
      closed = true;
      if (ticker) { clearInterval(ticker); ticker = null; } // P2 B3
      await stopCast();
      for (const s of sessions.values()) await s.close().catch(() => {});
      sessions.clear();
      if (server) { server.closeAllConnections?.(); server.close(); server = null; }
      const c = ctx ?? (ctxPromise ? await ctxPromise.catch(() => null) : null);
      ctx = null; ctxPromise = null;
      if (realRaw || realChromeActive()) { realRaw = null; await detachRealChrome(); return; } // P2 C4: disconnect only
      if (c) await c.close().catch(() => {});
    },
  };
}

// P2 E3 (hook): isolated sessions register a resolver here (server/sessions.ts); null = no such session.
let sessionResolver: ((id: string) => (() => Promise<BrowserContext>) | null) | null = null;
export function setSessionContextResolver(f: typeof sessionResolver) { sessionResolver = f; }
// P2 F2: is this isolated session a running task's (never evicted)? Registered by server/sessions.ts.
let pinnedSession: ((id: string) => boolean) | null = null;
export function setPinnedSessionCheck(f: typeof pinnedSession) { pinnedSession = f; }

let singleton: ReturnType<typeof createBrowserHost> | null = null;
/** The process-wide browser host (lazy: no browser until the first browser tool call or context()). */
export function getBrowserHost(): ReturnType<typeof createBrowserHost> {
  if (!singleton) singleton = createBrowserHost();
  return singleton;
}
/** True if the singleton exists and its browser is running. */
export const browserHostLaunched = () => !!singleton?.launched();

// ---------------------------------------------------------------- P2 B3: operator wiring for frames
/** What the operator hands to builder modules for screencast frames (server/evidence.ts picks it up). */
export interface OperatorFrameDeps {
  bus: Bus;
  redactor: Redactor;
  frames: FrameStream;
  /** guard.suppressFrame(): wallet hidden mode. */
  suppress: () => boolean;
}
let operatorDeps: OperatorFrameDeps | null = null;
const operatorDepsWaiters: ((d: OperatorFrameDeps) => void)[] = [];
/** Called once by the operator. */
export function provideOperatorDeps(d: OperatorFrameDeps) {
  operatorDeps = d;
  for (const f of operatorDepsWaiters.splice(0)) f(d);
}
/** Run `f` with the operator's deps (now, or when the operator provides them). */
export function onOperatorDeps(f: (d: OperatorFrameDeps) => void) {
  if (operatorDeps) f(operatorDeps); else operatorDepsWaiters.push(f);
}
