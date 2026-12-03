// P2 M3: the same start state for a learning run and its replay. verify replays a learned
// flow from a cleared origin; an exploring suite run started on whatever the previous suite flow left (a cart, a login),
// so its quantity / remove steps met another cart than the replay did (I3: cart replayed 24/30, then "Go to checkout"
// was gone). An exploring suite task on a local test host that asks for it (`params.learnFresh: <origin>`, set by the
// suite hook) starts from a cleared origin too: cookies and storage of that one origin in the task's own browser context,
// sessionStorage of its open tabs, and those tabs parked on about:blank (in-memory app state). Never in the user's real
// Chrome, never another origin than the task's own local site, never the daemon's own origin. The learn hooks start it at
// task start; the compile marks a run "complete" (cacheable) only when the clean start finished before the first action.
import type { BrowserContext } from 'playwright-core';
import type { Task } from '../types.js';
import { BROWSER, domainOf } from '../config.js';
import { siteMatches } from '../purchase.js';
import { localOrigin } from './fixture-store.js';

/** A task's clean start: requested, then done (ok or not) at a time. */
export type FreshState = { origin: string; requested: number; doneAt?: number; ok?: boolean };
const states = new Map<string, FreshState>();
export const freshState = (taskId: string): FreshState | undefined => states.get(taskId);
export const dropFresh = (taskId: string) => { states.delete(taskId); };

const exploringIntent = (i: string | undefined) => !!i && /^suite-/.test(i) && !/-cleanup$/.test(i);

/** The origin a task may start clean on, or undefined (not asked, not exploring, not local, not its own site, ...). */
export function freshOrigin(task: Pick<Task, 'intent' | 'site' | 'params'>): string | undefined {
  const want = (task.params as { learnFresh?: unknown } | undefined)?.learnFresh;
  if (typeof want !== 'string' || !exploringIntent(task.intent) || BROWSER !== 'playwright') return undefined;
  if (Array.isArray((task.params as { leanSections?: unknown }).leanSections)) return undefined; // one session, several flows
  const origin = localOrigin(want);
  if (!origin || origin !== want) return undefined;
  const host = domainOf(origin);
  const site = task.site ? domainOf(task.site.includes('://') ? task.site : `http://${task.site}`) : undefined;
  if (!host || !site || !siteMatches(site, host)) return undefined; // only the task's own site
  try { // never the daemon's own origin (the cockpit on 127.0.0.1 / localhost)
    const u = new URL(origin);
    const own = Number(process.env.AUTOPILOT_PORT ?? 7777);
    if (Number(u.port || 80) === own) return undefined; // any local name on the daemon's port (foo.localhost too)
  } catch { return undefined; }
  return origin;
}

/** Clear one local origin in a context: cookies + storage (CDP), its tabs' sessionStorage, tabs parked on about:blank. */
export async function clearOriginIn(ctx: BrowserContext, origin: string): Promise<void> {
  const page = ctx.pages().find((p) => !p.isClosed()) ?? await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  try {
    await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'cookies,local_storage,indexeddb,websql,cache_storage,service_workers' });
  } finally { await cdp.detach().catch(() => {}); }
  // cookies of the host (any port: cookies have no port) only for a *.localhost / *.test name: bare localhost or 127.x
  // also holds other local apps' (and the cockpit's) cookies, so there only clearDataForOrigin above clears
  const hn = new URL(origin).hostname;
  if (/\.(localhost|test)$/i.test(hn)) await ctx.clearCookies({ domain: hn });
  for (const p of ctx.pages()) {
    if (p.isClosed()) continue;
    let o = '';
    try { o = new URL(p.url()).origin; } catch { /* about:blank */ }
    if (o !== origin) continue;
    await p.evaluate(() => { try { sessionStorage.clear(); localStorage.clear(); } catch { /* blocked */ } }).catch(() => {});
    await p.goto('about:blank', { timeout: 5000 }).catch(() => {});
  }
}

/** Start the clean start of a task (fire and forget: the result lands in freshState). Never throws. */
export function startFresh(task: Pick<Task, 'id' | 'intent' | 'site' | 'params'>, getContext?: () => Promise<BrowserContext>, started?: () => boolean): Promise<void> | undefined {
  const origin = freshOrigin(task);
  if (!origin) return undefined;
  const st: FreshState = { origin, requested: Date.now() };
  states.set(task.id, st);
  while (states.size > 50) states.delete(states.keys().next().value!);
  return (async () => {
    try {
      // never in the user's real Chrome (it would wipe their own cookies and storage for that site)
      const realChrome = await import('../real-chrome.js').then((m) => m.realChromeConsented()).catch(() => true);
      if (realChrome || started?.()) { st.ok = false; return; }
      const ctx = getContext ? await getContext() : await (async () => {
        const iso = (await import('../sessions.js')).sessionContextFor(task.id);
        return iso ?? (await import('../browser-host.js')).getBrowserHost().context();
      })();
      // never under a run that has begun (it would wipe its state mid-run): then it simply had no clean start
      if (started?.()) { st.ok = false; return; }
      await clearOriginIn(ctx, origin);
      st.ok = true;
    } catch (e) {
      st.ok = false;
      console.error('[learn]', `clean start of ${task.id} failed: ${(e as Error).message.slice(0, 160)}`);
    } finally { st.doneAt = Date.now(); }
  })();
}

/** Did the task get its clean start before its first browser action (`firstAt`, ms)? undefined: none was asked. */
export function freshBefore(taskId: string, firstAt: number | undefined): boolean | undefined {
  const st = states.get(taskId);
  if (!st) return undefined;
  return st.ok === true && st.doneAt !== undefined && (firstAt === undefined || st.doneAt <= firstAt);
}
