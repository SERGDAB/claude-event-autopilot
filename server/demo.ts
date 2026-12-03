// P2 (D1): the bundled demo shops on demand, for `/autopilot:try` (no manual server start). POST /api/demo/start (behind
// the bearer check) spawns demo/serve.mjs once per daemon on free ports and returns the shop URLs. The demo server's
// /__mail endpoint is off here (DEMO_MAIL=off: no unauthenticated writes into the user's home), no eval token is set
// (no /__test control), and it exits by itself when this daemon is gone (DEMO_PARENT_PID), also after a hard kill.
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type express from 'express';
import { REPO_ROOT, paths } from './config.js';
import { registerRoutes } from './runtime.js';

export const DEMO_STORES = ['nordic-mugs', 'kortkongen', 'samlerhjornet'] as const;
type Demo = { child: ChildProcess; shopPort: number; urls: Record<string, string> };
let demo: Demo | null = null;
let starting: Promise<Demo> | null = null;

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const a = s.address(); const p = typeof a === 'object' && a ? a.port : 0; s.close(() => resolve(p)); });
  });
}

/** `want` if nothing listens on it, else a free port. */
export function portOr(want: number): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.unref();
    s.once('error', () => { void freePort().then(resolve); });
    s.listen(want, '127.0.0.1', () => s.close(() => resolve(want)));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function up(port: number): Promise<boolean> {
  try { return (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; }
}

export async function startDemo(): Promise<Demo> {
  if (demo && demo.child.exitCode === null && (await up(demo.shopPort))) return demo;
  if (starting) return starting;
  starting = (async () => {
    // Fixed ports when free: a learned demo flow keeps its origin (host:port), so random ports would break the replay
    // after a daemon restart. Fallback: any free port (that flow then relearns once).
    const [shopPort, payPort, wallPort] = [await portOr(18088), await portOr(18089), await portOr(18097)];
    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'demo', 'serve.mjs')], {
      cwd: paths.home, stdio: 'ignore', windowsHide: true, // P2 M2: not the plugin folder (a cwd locks it on Windows)
      env: { ...process.env, SHOP_PORT: String(shopPort), PAY_PORT: String(payPort), WALL_PORT: String(wallPort),
        AUTOPILOT_HOME: paths.home, DEMO_MAIL: 'off', DEMO_PARENT_PID: String(process.pid), EVAL_TOKEN: '', DEMO_VARIANTS: '' },
    });
    const until = Date.now() + 10_000;
    while (Date.now() < until && child.exitCode === null && !(await up(shopPort))) await sleep(150);
    if (!(await up(shopPort))) { child.kill(); throw new Error('the demo shops did not start'); }
    const urls = Object.fromEntries(DEMO_STORES.map((s) => [s, `http://${s}.localhost:${shopPort}/`]));
    demo = { child, shopPort, urls };
    child.once('exit', () => { if (demo?.child === child) demo = null; });
    return demo;
  })().finally(() => { starting = null; });
  return starting;
}

export function stopDemo() { if (demo) { demo.child.kill(); demo = null; } }
process.once('exit', stopDemo);

registerRoutes((app: express.Express) => {
  app.post('/api/demo/start', async (_req, res) => {
    try {
      const d = await startDemo();
      res.json({ ok: true, shops: d.urls, note: 'Local demo shops bundled with Autopilot (fake products, fake payments, nothing real is bought).' });
    } catch (e) { res.status(500).json({ ok: false, error: (e as Error).message }); }
  });
});
