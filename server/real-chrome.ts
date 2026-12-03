// P2 C4: "Your real Chrome" mode. With the user's consent (approval PIN), Autopilot attaches to the
// user's own running Chrome through the Playwright Extension (Chrome Web Store id below) instead of launching its own
// window. Why this route: Chrome 136+ ignores --remote-debugging-port on the default profile (we never try), and the
// extension's chrome.debugger bridge only reaches tabs the client created or that were opened from them
// (extension tabRegistry/clientSession ownership), grouped as "Autopilot". The user clicks Allow on the extension's
// connect page for every attach; we never pass an extension token.
//
// What this module owns: the consent record (settings.json `realChrome`), the extension check, the attach (through
// playwright-core's own relay, `tools.createBrowserWithInfo`, the code path Playwright MCP --extension uses), the
// "foreign tab" filter (tabs the user shared on the connect page are never touched), idle detach, and the state the
// guard reads (realChromeActive). Everything still goes through BrowserGuard; wallet card mode is off in this mode.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { paths } from './config.js';
import { PIN_FILE, verifyPin, pinMessage } from './approval-pin.js';

export const EXTENSION_ID = 'mmlmfjhmonkocbjadbfplnigmagldckm';
export const EXTENSION_URL = `https://chromewebstore.google.com/detail/playwright-extension/${EXTENSION_ID}`;
export const CONSENT_VERSION = 1;
const ATTACH_TIMEOUT_MS = () => Number(process.env.AUTOPILOT_REAL_CHROME_ATTACH_MS ?? 90_000) || 90_000;
const IDLE_DETACH_MS = () => Number(process.env.AUTOPILOT_REAL_CHROME_IDLE_MS ?? 15 * 60_000) || 15 * 60_000;

export const CONSENT_TEXT = `"Your real Chrome" mode

What changes:
  - Autopilot works in YOUR everyday Chrome, where you are already logged in, instead of its own window.
    Sites see your real browser, so bot checks and logins are much rarer.
  - Each time Autopilot connects, Chrome opens the Playwright Extension's connect page. Click Allow only when you
    asked Autopilot to do something. Do not select any of your existing tabs there.
  - Autopilot opens its OWN tabs, grouped as "Autopilot". It acts only in those tabs and in tabs they open.
    It never selects, reads or closes your other tabs (the extension enforces this too).
  - It only acts on sites the task names. Saved-card payment is OFF in this mode: you type the card yourself.
    Purchases still need your approval PIN.

What is technically possible (be aware):
  - While connected, the debugging connection could read your browser's cookies. Autopilot's code does not read them
    in this mode, but anything that can drive the connection could.
  - Anything on this PC that can open the extension's connect page can ask to attach. Only click Allow when you
    started an Autopilot task.
  - Chrome shows a "debugging this browser" bar while Autopilot is connected.

How to stop:
  - autopilot browser use-own          (back to Autopilot's own window; disconnects now)
  - or click Cancel on Chrome's debugging bar, or Disconnect in the extension, or remove the extension.
  - Autopilot disconnects by itself after ${Math.round(IDLE_DETACH_MS() / 60000)} minutes without browser work.`;

// ---------------------------------------------------------------- settings / consent

export interface RealChromeSettings {
  enabled: boolean;
  consentAt?: string;
  consentVersion?: number;
  /** sha256 of the stored PIN record: a changed or forged PIN voids the consent. */
  pinStamp?: string;
  channel?: 'chrome' | 'msedge';
  /** Chrome user data dir (default: the channel's standard one). Tests use a throwaway dir. */
  userDataDir?: string;
  /** Profile directory name ("Default", "Profile 1"). Default: the last used profile with the extension. */
  profileDir?: string;
}

const settingsFile = () => path.join(paths.home, 'settings.json');
function readSettings(): Record<string, unknown> {
  try { const j = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
}
function writeSettings(patch: Record<string, unknown>) {
  const next = { ...readSettings(), ...patch }; // read-modify-write: other keys survive
  fs.mkdirSync(paths.home, { recursive: true });
  const tmp = settingsFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, settingsFile());
}

export function pinStamp(): string | null {
  try { return createHash('sha256').update(fs.readFileSync(PIN_FILE(), 'utf8')).digest('hex').slice(0, 32); } catch { return null; }
}

export function readRealChrome(): RealChromeSettings {
  const r = readSettings().realChrome as RealChromeSettings | undefined;
  return r && typeof r === 'object' ? { ...r, enabled: r.enabled === true } : { enabled: false };
}

/** Is real-Chrome mode switched on with a valid consent? Pure over the settings + current PIN stamp. */
export function consentState(s: RealChromeSettings = readRealChrome(), stamp: string | null = pinStamp()): { ok: true } | { ok: false; why: string } {
  if (!s.enabled) return { ok: false, why: 'off' };
  if (s.consentVersion !== CONSENT_VERSION) return { ok: false, why: 'the consent is from an older version; run `autopilot browser use-real-chrome` again' };
  if (!stamp || !s.pinStamp || s.pinStamp !== stamp) return { ok: false, why: 'the consent is not bound to the current approval PIN; run `autopilot browser use-real-chrome` again' };
  return { ok: true };
}

/** Turn the mode on. Needs the approval PIN (the same proof as a purchase). */
export function enableRealChrome(pin: string, opts: { channel?: 'chrome' | 'msedge'; userDataDir?: string; profileDir?: string } = {}): { ok: boolean; error?: string } {
  const v = verifyPin(pin);
  if (!v.ok) return { ok: false, error: pinMessage(v) };
  const stamp = pinStamp();
  if (!stamp) return { ok: false, error: 'No approval PIN is set.' };
  const rc: RealChromeSettings = {
    enabled: true, consentAt: new Date().toISOString(), consentVersion: CONSENT_VERSION, pinStamp: stamp,
    channel: opts.channel ?? 'chrome',
    ...(opts.userDataDir ? { userDataDir: path.resolve(opts.userDataDir) } : {}),
    ...(opts.profileDir ? { profileDir: opts.profileDir } : {}),
  };
  writeSettings({ realChrome: rc });
  return { ok: true };
}

export function disableRealChrome() {
  const cur = readRealChrome();
  writeSettings({ realChrome: { ...cur, enabled: false, pinStamp: undefined } });
}

// ---------------------------------------------------------------- extension check (pure fs)

export function defaultUserDataDir(channel: 'chrome' | 'msedge' = 'chrome'): string {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return channel === 'msedge' ? path.join(local, 'Microsoft', 'Edge', 'User Data') : path.join(local, 'Google', 'Chrome', 'User Data');
  }
  if (process.platform === 'darwin')
    return path.join(home, 'Library', 'Application Support', channel === 'msedge' ? 'Microsoft Edge' : path.join('Google', 'Chrome'));
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), channel === 'msedge' ? 'microsoft-edge' : 'google-chrome');
}

function profileHasExtension(profileDir: string): boolean {
  if (fs.existsSync(path.join(profileDir, 'Extensions', EXTENSION_ID))) return true;
  for (const f of ['Preferences', 'Secure Preferences']) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(profileDir, f), 'utf8'));
      const rec = j?.extensions?.settings?.[EXTENSION_ID];
      if (rec && typeof rec === 'object' && Object.keys(rec).length) return true;
    } catch { /* next */ }
  }
  return false;
}

/** Where the extension is installed (profile dir name), or why not. Reads only folder names and extension records. */
export function extensionStatus(s: RealChromeSettings = readRealChrome()): { installed: boolean; userDataDir: string; profile?: string; profiles: string[] } {
  const userDataDir = s.userDataDir ?? defaultUserDataDir(s.channel ?? 'chrome');
  let profiles: string[] = [];
  try { profiles = fs.readdirSync(userDataDir).filter((e) => e === 'Default' || /^Profile \d+$/.test(e)); } catch { /* no dir */ }
  let lastUsed: string | undefined;
  try { lastUsed = JSON.parse(fs.readFileSync(path.join(userDataDir, 'Local State'), 'utf8'))?.profile?.last_used; } catch { /* none */ }
  const order = s.profileDir ? [s.profileDir] : lastUsed && profiles.includes(lastUsed) ? [lastUsed, ...profiles.filter((p) => p !== lastUsed)] : profiles;
  const profile = order.find((p) => profileHasExtension(path.join(userDataDir, p)));
  return { installed: !!profile, userDataDir, ...(profile ? { profile } : {}), profiles };
}

// ---------------------------------------------------------------- runtime state

let active = false;
let foreign = new WeakSet<Page>();
let attached: { browser: Browser; context: BrowserContext } | null = null;
let lastActivity = Date.now();
let idleTimer: NodeJS.Timeout | null = null;
let onIdle: (() => void) | null = null;
let daemonOrigin: string | null = null;
let lastFallback: string | null = null;

/** True while Autopilot is attached to the user's real Chrome. */
export const realChromeActive = () => active;
/** True when real-Chrome mode is on (consented) or attached: wallet card mode stays off. */
export const realChromeConsented = () => active || consentState().ok;
/** Why the last attach fell back to Autopilot's own window (for status/doctor), or null. */
export const lastFallbackReason = () => lastFallback;
/** The daemon's own origin (cockpit): never an Autopilot work tab, even in real Chrome. */
export function setDaemonOrigin(o: string | null) { daemonOrigin = o; }

/** May Autopilot touch this page? In own-window mode: always. In real Chrome: not tabs the user shared at attach. */
export function isOwnedPage(p: Page | null | undefined): boolean {
  if (!p) return false;
  if (!active) return true;
  if (foreign.has(p)) return false;
  if (daemonOrigin) { try { if (new URL(p.url()).origin === daemonOrigin) return false; } catch { /* about:blank */ } }
  return true;
}

/** A browser action happened (resets the idle detach). */
export function touchRealChrome() { lastActivity = Date.now(); }

/**
 * The context Playwright MCP gets in real-Chrome mode: the same context, but pages() hides the tabs the user shared on
 * the connect page, so Playwright MCP never makes one of them its current tab. (Page events after attach come only
 * for tabs the extension let us own.)
 */
export function scopedContext(ctx: BrowserContext): BrowserContext {
  return new Proxy(ctx, {
    get(t, k) {
      if (k === 'pages') return () => t.pages().filter((p) => isOwnedPage(p));
      const v = Reflect.get(t, k, t);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}

/** Env the relay would read; a token here would skip the user's Allow click. Removed before every attach. */
export const RELAY_ENV = ['PLAYWRIGHT_MCP_EXTENSION_TOKEN', 'PWTEST_EXTENSION_USER_DATA_DIR', 'PWTEST_EXTENSION_PROTOCOL', 'PWTEST_EXTENSION_CONNECT_TIMEOUT', 'PLAYWRIGHT_MCP_PROFILE_DIR_NAME', 'PLAYWRIGHT_MCP_BROWSER', 'PLAYWRIGHT_MCP_EXECUTABLE_PATH'];

type CreateBrowserWithInfo = (config: Record<string, unknown>, clientInfo: Record<string, unknown>, cliOptions: Record<string, unknown>, bindOptions: Record<string, unknown>) =>
  Promise<{ browser: Browser; idleTimer?: { dispose(): void } }>;
function relayEntry(): CreateBrowserWithInfo {
  const req = createRequire(import.meta.url);
  const bundle = req('playwright-core/lib/coreBundle') as { tools?: { createBrowserWithInfo?: CreateBrowserWithInfo } };
  const f = bundle.tools?.createBrowserWithInfo;
  if (typeof f !== 'function') throw new Error('this playwright-core has no extension relay (tools.createBrowserWithInfo); real Chrome mode needs the pinned version');
  return f;
}

export class RealChromeUnavailable extends Error {}
/** The user disconnected Autopilot from their Chrome (debugging bar Cancel / extension Disconnect) during this task. */
export class RealChromeUserDetached extends Error {}
let userDetached = false;
/** Browser host: the connection dropped without us asking. Until the next task, browser actions stop (no fallback). */
export function markUserDetached() { userDetached = true; }
/** A new task starts: it may ask to connect again. */
export function clearUserDetached() { userDetached = false; }

/**
 * Attach to the user's Chrome through the extension. Resolves with the (scoped) context, or throws
 * RealChromeUnavailable with a user-facing reason. Never launches or kills the user's browser.
 */
export async function attachRealChrome(opts: { onIdle: () => void; log?: (...a: unknown[]) => void }): Promise<{ context: BrowserContext; raw: BrowserContext; firstPage: Page }> {
  const log = opts.log ?? (() => {});
  const c = consentState();
  if (!c.ok) throw new RealChromeUnavailable(c.why === 'off' ? 'real Chrome mode is off' : c.why);
  if (userDetached) throw new RealChromeUserDetached('You disconnected Autopilot from your Chrome, so this task stops using the browser. Start the task again to reconnect (or `autopilot browser use-own` for Autopilot\'s own window).');
  const s = readRealChrome();
  const ext = extensionStatus(s);
  if (!ext.installed)
    throw new RealChromeUnavailable(`the Playwright Extension is not installed in ${s.profileDir ? `profile "${s.profileDir}" of ` : ''}${ext.userDataDir}. Install it from ${EXTENSION_URL} in the Chrome profile you want Autopilot to use`);
  for (const k of RELAY_ENV) delete process.env[k];
  const create = relayEntry();
  const channel = s.channel ?? 'chrome';
  const config = {
    browser: { browserName: 'chromium', launchOptions: { channel }, ...(s.userDataDir ? { userDataDir: s.userDataDir } : {}), isolated: false },
    extension: true, tabGroup: true, sessionName: 'Autopilot', sessionColor: 'blue', background: false, timeouts: {},
  };
  let abandoned = false;
  const pending = create(config, { clientName: 'Autopilot', name: 'Autopilot' }, { browser: channel, profileDirName: ext.profile }, { title: 'autopilot', workspaceDir: paths.home });
  // Relay binds the browser to a local Playwright endpoint: close it right away (nothing else may drive the tabs).
  const settle = async (info: { browser: Browser; idleTimer?: { dispose(): void } }) => {
    info.idleTimer?.dispose();
    await (info.browser as unknown as { unbind?: () => Promise<void> }).unbind?.().catch(() => {});
    return info.browser;
  };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_r, reject) => { timer = setTimeout(() => reject(new RealChromeUnavailable(`nobody clicked Allow on the extension's connect page within ${Math.round(ATTACH_TIMEOUT_MS() / 1000)} s (close that tab in Chrome)`)), ATTACH_TIMEOUT_MS()); });
  let browser: Browser;
  try {
    browser = await Promise.race([pending.then(settle), timeout]);
  } catch (e) {
    abandoned = true;
    // a late Allow must not leave an attached, untracked browser: disconnect it the moment it arrives
    void pending.then(settle).then((b) => b.close().catch(() => {}), () => {});
    if (e instanceof RealChromeUnavailable) throw e;
    throw new RealChromeUnavailable(`could not attach: ${(e as Error).message.split('\n')[0]}`);
  } finally { clearTimeout(timer); }
  if (abandoned) throw new RealChromeUnavailable('attach abandoned');
  const raw = browser.contexts()[0];
  if (!raw) { await browser.close().catch(() => {}); throw new RealChromeUnavailable('the extension connected but exposed no browser context'); }
  foreign = new WeakSet<Page>();
  for (const p of raw.pages()) foreign.add(p); // tabs the user shared on the connect page: never ours
  active = true;
  attached = { browser, context: raw };
  lastFallback = null;
  browser.on('disconnected', () => { if (attached?.browser === browser) markDetached(); });
  const firstPage = await raw.newPage(); // our own tab, in the "Autopilot" group
  lastActivity = Date.now();
  onIdle = opts.onIdle;
  if (idleTimer) clearInterval(idleTimer);
  idleTimer = setInterval(() => { if (active && Date.now() - lastActivity > IDLE_DETACH_MS()) { log('real chrome idle: detaching'); onIdle?.(); } }, 30_000);
  idleTimer.unref?.();
  log(`attached to real ${channel} (profile ${ext.profile})`);
  return { context: scopedContext(raw), raw, firstPage };
}

function markDetached() {
  active = false;
  attached = null;
  if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
}

/** Disconnect from the user's Chrome (CDP disconnect: Chrome and its tabs stay open). */
export async function detachRealChrome(): Promise<boolean> {
  const a = attached;
  markDetached();
  if (!a) return false;
  await a.browser.close().catch(() => {}); // connected browser: close() = disconnect
  return true;
}

let notifier: ((text: string, level: 'info' | 'warn') => void) | null = null;
/** Where attach/detach/fallback messages go (the cockpit toast + server log), set once by server/c4.ts. */
export function setRealChromeNotifier(f: typeof notifier) { notifier = f; }
export function notifyRealChrome(text: string, level: 'info' | 'warn' = 'info') {
  if (notifier) notifier(text, level); else console.error(`[real-chrome] ${text}`);
}

/** Remember why real Chrome was not used this time (shown by `autopilot browser status`). */
export function noteFallback(why: string) { lastFallback = why; }

/** Tests: pretend to be attached to `ctx` (whose current pages count as the user's shared tabs). */
export function _testAttach(ctx: BrowserContext | null, browser?: Browser) {
  if (!ctx) { markDetached(); foreign = new WeakSet(); return; }
  foreign = new WeakSet<Page>();
  for (const p of ctx.pages()) foreign.add(p);
  active = true;
  attached = browser ? { browser, context: ctx } : null;
}
