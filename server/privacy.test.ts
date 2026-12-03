// P2 E3: nothing in your repo, and proof of it (WAVE2 item 6). Plain script: npx tsx server/privacy.test.ts
// The test runs from a temp git repository as the working directory (as when Claude Code runs Autopilot in a project):
//   - in-process writers (flows store, log, outcomes, suite fixtures, Playwright MCP output via the browser host over a
//     headless isolated session) all write under AUTOPILOT_HOME;
//   - the real CLI started with cwd = the project (flows, flows diff, suite list, cleanup --dry-run, doctor --privacy);
//   - afterwards `git status --porcelain` is empty and `doctor --privacy` reports ok; a planted .playwright-mcp file is
//     flagged; an exported spec is listed as "exported by you", not as an artefact.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-privacy-home-'));
const PROJECT = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-privacy-project-'));
process.env.AUTOPILOT_HOME = HOME;
process.env.AUTOPILOT_FLOWS_KEY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-privacy-keys-'));
const git = (...a: string[]) => spawnSync('git', ['-C', PROJECT, ...a], { encoding: 'utf8', windowsHide: true });
git('init', '-q');
fs.writeFileSync(path.join(PROJECT, 'index.html'), '<h1>my app</h1>\n');
git('add', '.');
git('-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-qm', 'init');
process.chdir(PROJECT);

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 800) : ''}`);
  if (!cond) failures++;
};
const porcelain = () => git('status', '--porcelain', '--untracked-files=all').stdout.trim();

const { paths, ensureHome } = await import('./config.js');
const P = await import('./privacy.js');
ensureHome();

// ---------- in-process writers ----------
{
  const S = await import('./learn/store.js');
  S.saveNewVersion({ id: 'shop.localhost/buy', domain: 'shop.localhost', intent: 'buy', params: [], steps: [{ id: 's1', label: 'Open', kind: 'goto', url: 'http://shop.localhost/', post: {} }], note: 'n', status: 'candidate', provenance: { taskIds: ['t_1'] } }, 'note');
  S.recordRun('shop.localhost/buy', 1, true);
  const L = await import('./log.js');
  L.initLogFile(paths.log, { mirror: false });
  L.write('info', 'privacy-test', 'hello');
  const O = await import('./outcomes.js');
  O.recordVerdict('t_1', 'up');
  const { writeTestCard } = await import('./suites/image.js');
  writeTestCard(paths.uploads, 'suite-x-card.png', 'TEST');
  const { BROWSER_OUT_DIR } = await import('./wallet.js');
  check('Playwright MCP output dir is absolute and under the home', path.isAbsolute(BROWSER_OUT_DIR()) && path.resolve(BROWSER_OUT_DIR()).startsWith(path.resolve(HOME)), BROWSER_OUT_DIR());
  check('every home path is under the home', Object.values(paths).every((p) => path.resolve(p).startsWith(path.resolve(HOME))));
}

// ---------- Playwright MCP (the browser host's endpoint) over a headless isolated session ----------
{
  const { chromium } = await import('playwright-core');
  let channel: string | null = null;
  for (const ch of ['chrome', 'msedge']) { try { const b = await chromium.launch({ channel: ch, headless: true }); await b.close(); channel = ch; break; } catch { /* next */ } }
  if (!channel) {
    if (process.env.AUTOPILOT_CI) { console.log('FAIL  no Chrome or Edge on this CI runner'); failures++; } else console.log('SKIP  no Chrome or Edge: Playwright MCP output check skipped');
  } else {
    const site = http.createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end('<!doctype html><title>x</title><main><h1>Hi</h1><button>Go</button><script>console.log("hello from the page")</script></main>'); });
    await new Promise<void>((r) => site.listen(0, '127.0.0.1', () => r()));
    const port = (site.address() as AddressInfo).port;
    const SS = await import('./sessions.js');
    const pool = SS.createSessionPool({ max: 1, launch: (headless) => chromium.launch({ channel: channel!, headless }) });
    SS.setSessionPool(pool);
    await pool.acquire('priv', {});
    const { createBrowserHost } = await import('./browser-host.js');
    const host = createBrowserHost({ profileDir: path.join(HOME, 'browser-profile') }); // default outputDir: the home
    await host.start();
    const cfg = host.mcpConfig();
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const c = new Client({ name: 't', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: { ...(cfg.headers as Record<string, string>), 'x-autopilot-session': 'priv' } } }));
    for (const [name, args] of [['browser_navigate', { url: `http://127.0.0.1:${port}/` }], ['browser_snapshot', {}], ['browser_console_messages', {}], ['browser_take_screenshot', {}], ['browser_click', { element: 'Go', target: 'e3' }]] as const)
      await c.callTool({ name, arguments: args as Record<string, unknown> }, undefined, { timeout: 60_000 }).catch(() => null);
    await c.close();
    await host.close();
    await pool.close();
    site.close();
    const out = fs.existsSync(path.join(HOME, '.playwright-mcp')) ? fs.readdirSync(path.join(HOME, '.playwright-mcp')) : [];
    check('Playwright MCP wrote its snapshots/logs under the home', out.length > 0, out);
  }
}

// ---------- the real CLI, run from the project ----------
{
  const tsx = createRequire(import.meta.url).resolve('tsx/cli');
  const cli = (...a: string[]) => spawnSync(process.execPath, [tsx, path.join(ROOT, 'cli', 'autopilot.ts'), ...a], { cwd: PROJECT, encoding: 'utf8', windowsHide: true, timeout: 90_000, env: { ...process.env, AUTOPILOT_NO_OPEN: '1' } });
  for (const a of [['flows'], ['flows', 'diff', 'shop.localhost/buy'], ['suite', 'list'], ['cleanup', '--dry-run'], ['flows', 'approve', 'shop.localhost/buy@v1']]) {
    const r = cli(...a);
    check(`autopilot ${a.join(' ')} runs from the project`, r.status !== null && /^\{/.test(r.stdout.trim()), { status: r.status, out: r.stdout.slice(0, 200), err: r.stderr.slice(0, 300) });
    if (a[1] === 'approve') check('flows approve refuses without a real terminal (an AI cannot approve)', /your own terminal/.test(r.stdout) && r.status === 1, r.stdout);
  }
  const d = cli('doctor', '--privacy');
  let rep: ReturnType<typeof P.privacyReport> | null = null;
  try { rep = JSON.parse(d.stdout); } catch { /* checked below */ }
  check('doctor --privacy: ok, home listed with sizes, nothing in the project', !!rep && rep.ok && rep.project.artefacts.length === 0 && rep.home.entries.some((e) => /flows$/.test(e.path) && e.bytes > 0) && fs.realpathSync(rep.project.dir) === fs.realpathSync(PROJECT), d.stdout.slice(0, 600)); // real paths: /var is a link on macOS
  check('doctor --privacy lists where else things live and what only an explicit command writes', !!rep && rep.outsideHome.length >= 2 && rep.onlyWhenYouAsk.length === 4);
}

check('git status --porcelain is empty after all of it', porcelain() === '', porcelain());

// ---------- the check itself flags artefacts ----------
{
  fs.mkdirSync(path.join(PROJECT, 'sub', '.playwright-mcp'), { recursive: true });
  fs.writeFileSync(path.join(PROJECT, 'sub', '.playwright-mcp', 'page-2026-12-02T10-00-00-000Z.yml'), '- x');
  fs.writeFileSync(path.join(PROJECT, 'console-2026-12-02T10-00-00-000Z.log'), 'x');
  fs.mkdirSync(path.join(PROJECT, 'e2e'), { recursive: true });
  fs.writeFileSync(path.join(PROJECT, 'e2e', 'buy.spec.ts'), '// Generated by `autopilot flow export --spec` from learned flow x v1 (verified).\n');
  fs.mkdirSync(path.join(PROJECT, 'node_modules', '.playwright-mcp'), { recursive: true }); // dependencies are not scanned
  const now = Date.now();
  const r = P.checkProject(PROJECT, { windows: [{ start: now - 60_000, end: now + 60_000 }] });
  check('planted Playwright MCP output is flagged', r.artefacts.includes(`sub${path.sep}.playwright-mcp${path.sep}`) && r.artefacts.includes('console-2026-12-02T10-00-00-000Z.log'), r.artefacts);
  check('node_modules is not scanned', !r.artefacts.some((a) => a.startsWith('node_modules')));
  check('an exported spec is the user\'s own export, not an artefact', r.exportedByYou.includes(path.join('e2e', 'buy.spec.ts')) && !r.artefacts.some((a) => a.includes('buy.spec')));
  check('git changes during a task window are listed for the user to check', (r.git?.changedDuringRuns.length ?? 0) >= 2, r.git);
  check('privacyReport is not ok with artefacts present', !P.privacyReport({ projectDir: PROJECT }).ok);
}
// per OS: "C:\Users\x" is a relative name on macOS/Linux (found by CI)
const [tHome, tDir] = process.platform === 'win32' ? ['C:\\Users\\x\\.autopilot', 'C--Users-x--autopilot'] : ['/Users/x/.autopilot', '-Users-x--autopilot'];
check('transcript dir naming', P.transcriptDirOf(tHome).endsWith(path.join('.claude', 'projects', tDir)));

process.chdir(os.tmpdir());
console.log(failures ? `\n${failures} failure(s)` : '\nall passed');
process.exit(failures ? 1 : 0);
