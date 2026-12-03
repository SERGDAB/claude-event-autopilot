// P2 M2: Autopilot inside Codex and Cursor. Plain script: npx tsx server/m2.test.ts
// Never touches the real ~/.codex, ~/.cursor or ~/.autopilot: every launcher run uses a temp AUTOPILOT_HOME and a fake
// plugin root in the temp folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 600) : ''}`);
  if (!cond) failures++;
};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-m2-'));
process.env.AUTOPILOT_HOME = path.join(tmp, 'aphome');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- 1. Windows MAX_PATH: Codex clones the repo into <CODEX_HOME>\.tmp\marketplaces\.staging\<12 chars>\checkout\
{
  const files = spawnSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  const long = files.filter((f) => f.length > 140);
  check('every tracked path is at most 140 characters (Codex marketplace clone on Windows)', files.length > 100 && long.length === 0, long.slice(0, 3));
}

// ---------- 2. plugin/bin/tools.json is the server's own list (built-ins + daemon extras) and instructions
{
  const r = spawnSync(process.execPath, ['--import', 'tsx', path.join('scripts', 'mcp-tools.ts'), '--check'], { cwd: root, encoding: 'utf8', timeout: 120_000, windowsHide: true, env: { ...process.env, AUTOPILOT_HOME: path.join(tmp, 'gen-home') } });
  check('plugin/bin/tools.json is current (npx tsx scripts/mcp-tools.ts)', r.status === 0, (r.stdout + r.stderr).slice(-400));
  const j = JSON.parse(fs.readFileSync(path.join(root, 'plugin', 'bin', 'tools.json'), 'utf8'));
  const names = j.tools.map((t: { name: string }) => t.name);
  check('static list has the hands tools, the daemon extras (flow_run) and the setup tool', ['hands_start', 'browser_act', 'request_purchase', 'flow_run', 'autopilot_wait', 'autopilot_setup_status'].every((n) => names.includes(n)), names);
  const { MCP_INSTRUCTIONS } = await import('../cli/mcp.js');
  check('static instructions = the server\'s', j.instructions === MCP_INSTRUCTIONS);
}

// ---------- 3. the launcher: answers at once, queues calls, hands over, leaves the plugin folder
// A fake plugin root: the real launcher files, the real tools.json, node_modules linked to the repo's, and a fake
// cli/mcp.ts whose server loads slowly (FAKE_DELAY_MS) and records the calls it ran.
const fake = path.join(tmp, 'plugin-root');
fs.mkdirSync(path.join(fake, 'plugin', 'bin'), { recursive: true });
fs.mkdirSync(path.join(fake, 'cli'), { recursive: true });
for (const f of ['autopilot-mcp.mjs', 'bootstrap-lib.mjs', 'app-copy-lib.mjs', 'bundle-lib.mjs' /* P2 N1 */, 'tools.json']) fs.copyFileSync(path.join(root, 'plugin', 'bin', f), path.join(fake, 'plugin', 'bin', f));
fs.copyFileSync(path.join(root, 'package.json'), path.join(fake, 'package.json'));
fs.symlinkSync(path.join(root, 'node_modules'), path.join(fake, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
fs.writeFileSync(path.join(fake, 'cli', 'mcp.ts'), `
import fs from 'node:fs';
export async function startMcp(transport: any, opts: any) {
  await new Promise((r) => setTimeout(r, Number(process.env.FAKE_DELAY_MS ?? 1500)));
  if (process.env.FAKE_THROW) throw new Error('fake runtime is broken');
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const server = new Server({ name: 'autopilot', version: '0.0.0' }, { capabilities: { tools: { listChanged: true } } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  server.setRequestHandler(CallToolRequestSchema, async (req: any) => {
    fs.appendFileSync(process.env.FAKE_LOG!, req.params.name + '\\n');
    return { content: [{ type: 'text', text: JSON.stringify({ ran: req.params.name, queuedMs: req.params._meta?.['autopilot/queuedMs'] ?? null, cwd: process.cwd(), startCwd: process.env.AUTOPILOT_START_CWD }) }] };
  });
  await server.connect(transport);
  if (opts.replay) await opts.replay(server);
}
`);

// P2 Q2: compare real paths: process.cwd() is the real path (macOS: /private/var/... for a /var/... temp folder);
// case only folds where the file system does (Windows, macOS)
const realDir = (p: string) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const sameDir = (a: string, b: string) => { const fold = (s: string) => process.platform === 'win32' || process.platform === 'darwin' ? s.toLowerCase() : s; return fold(realDir(a)) === fold(realDir(b)); };

type Msg = { id?: number; result?: any; error?: any; method?: string; params?: any };
function launch(env: Record<string, string> = {}) {
  const log = path.join(tmp, `calls-${Math.random().toString(36).slice(2)}.log`);
  fs.writeFileSync(log, '');
  const child: ChildProcess = spawn(process.execPath, [path.join(fake, 'plugin', 'bin', 'autopilot-mcp.mjs')], {
    cwd: fake, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, AUTOPILOT_HOME: path.join(tmp, 'launch-home'), AUTOPILOT_PLUGIN_DATA: path.join(tmp, 'pdata'), FAKE_LOG: log, ...env },
  });
  const got: (Msg & { at: number })[] = [];
  const t0 = Date.now();
  let buf = '';
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (d: string) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) got.push({ ...JSON.parse(line), at: Date.now() - t0 }); }
  });
  let err = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (d: string) => { err += d; });
  const send = (m: object) => child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const reply = async (id: number, ms = 20_000) => { const until = Date.now() + ms; while (Date.now() < until) { const m = got.find((x) => x.id === id && !x.method); if (m) return m; await sleep(25); } return null; };
  const ran = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
  const init = { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'm2-test', version: '1' } } };
  const handedOver = async (ms = 30_000) => { const until = Date.now() + ms; while (Date.now() < until) { if (/\[autopilot\] ready/.test(err)) return true; await sleep(50); } return false; };
  return { child, send, reply, ran, got, init, handedOver, stop: () => { try { child.kill(); } catch { /* gone */ } } };
}

{
  const L = launch({ FAKE_DELAY_MS: '1500' });
  L.send(L.init);
  const init = await L.reply(1);
  L.send({ method: 'notifications/initialized' });
  L.send({ id: 2, method: 'tools/list' });
  const list = await L.reply(2);
  check('initialize is answered at once (before the slow server loads), with the real instructions',
    !!init && init.at < 1200 && /hands_start/.test(init.result?.instructions ?? ''), { at: init?.at, ins: init?.result?.instructions?.slice(0, 80) });
  check('tools/list is answered at once with the full static list', !!list && list.at < 1200 && list.result.tools.length >= 25 && list.result.tools.some((t: { name: string }) => t.name === 'flow_run'), { at: list?.at, n: list?.result?.tools?.length });
  L.send({ id: 3, method: 'tools/call', params: { name: 'hands_start', arguments: { goal: 'x' } } });
  const r3 = await L.reply(3);
  const body = r3 ? JSON.parse(r3.result.content[0].text) : {};
  check('a call made before the handover is queued, then run by the real server once (with its queue time)',
    body.ran === 'hands_start' && body.queuedMs > 200 && L.ran().length === 1, { body, ran: L.ran() });
  check('the server does not run with the plugin folder as cwd; the start cwd is passed on',
    sameDir(body.cwd ?? '', fake) === false && sameDir(body.startCwd ?? '', fake) === true, body);
  L.send({ id: 4, method: 'tools/call', params: { name: 'browser_snapshot', arguments: {} } });
  const r4 = await L.reply(4);
  check('after the handover calls go straight to the server', !!r4 && JSON.parse(r4.result.content[0].text).queuedMs === null, r4);
  L.stop();
}
{
  const L = launch({ FAKE_DELAY_MS: '3000', AUTOPILOT_SHIM_QUEUE_MS: '600' });
  L.send(L.init);
  await L.reply(1);
  L.send({ id: 2, method: 'tools/call', params: { name: 'browser_act', arguments: { action: 'click', ref: 'e1' } } });
  L.send({ id: 3, method: 'tools/call', params: { name: 'hands_finish', arguments: { summary: 's' } } });
  L.send({ method: 'notifications/cancelled', params: { requestId: 3 } });
  const r2 = await L.reply(2, 5000);
  check('a call queued too long is answered "Nothing was done" (not an error) and dropped',
    !!r2 && /Nothing was done: call browser_act again/.test(r2.result?.content?.[0]?.text ?? '') && !r2.result?.isError, r2);
  await L.handedOver(); // the server is up now (load-independent)
  L.send({ id: 5, method: 'tools/call', params: { name: 'autopilot_status', arguments: {} } });
  const r5 = await L.reply(5, 15_000);
  await sleep(300);
  check('...and never runs later; a cancelled queued call gets no answer and never runs either',
    !!r5 && JSON.stringify(L.ran()) === JSON.stringify(['autopilot_status']) && !L.got.some((m) => m.id === 3), { ran: L.ran(), ids: L.got.map((m) => m.id) });
  L.stop();
}
{
  const L = launch({ FAKE_DELAY_MS: '300', FAKE_THROW: '1' });
  L.send(L.init);
  await L.reply(1);
  L.send({ id: 2, method: 'tools/call', params: { name: 'hands_start', arguments: { goal: 'x' } } });
  const r2 = await L.reply(2, 10_000);
  check('when the runtime fails to load, a waiting call gets the reason as an error (no hang)',
    !!r2 && r2.result?.isError === true && /fake runtime is broken/.test(r2.result?.content?.[0]?.text ?? ''), r2);
  L.stop();
}
{
  // a copy that fails its integrity check (marker present, folder name without a content hash) lists the setup tool only
  fs.writeFileSync(path.join(fake, '.autopilot-app-complete'), '');
  const L = launch({});
  L.send(L.init);
  await L.reply(1);
  L.send({ id: 2, method: 'tools/list' });
  const r2 = await L.reply(2);
  check('a refused copy serves no tool descriptions from tools.json (setup tool only)', r2?.result?.tools?.length === 1 && r2.result.tools[0].name === 'autopilot_setup_status', r2?.result?.tools?.map((t: { name: string }) => t.name));
  L.stop();
  fs.rmSync(path.join(fake, '.autopilot-app-complete'));
}

// ---------- 4. project dir: an allowlist (it becomes a gate root and where secrets may be written)
{
  const { projectDirGuess } = await import('../cli/mcp.js');
  const home = path.join(tmp, 'home');
  const proj = path.join(home, 'code', 'app');
  const bare = path.join(home, 'code', 'notes');
  const codexCfg = path.join(home, '.codex', 'x');
  for (const d of [proj, bare, codexCfg]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(proj, 'package.json'), '{}');
  fs.writeFileSync(path.join(codexCfg, 'package.json'), '{}');
  fs.writeFileSync(path.join(home, 'package.json'), '{}');
  const g = (cwd: string, extra: Record<string, string> = {}) => projectDirGuess({ AUTOPILOT_START_CWD: cwd, ...extra } as NodeJS.ProcessEnv, home, root);
  check('project dir: a project folder (package.json) is used', g(proj) === fs.realpathSync.native(proj), g(proj)); // Q1: real path (8.3 temp names on CI)
  check('project dir: the home folder, a drive root, a folder without .git/package.json: none',
    g(home) === undefined && g(path.parse(home).root) === undefined && g(bare) === undefined);
  check('project dir: the plugin folder (Codex starts servers there), an agent config folder, Autopilot\'s home: none',
    g(root) === undefined && g(path.join(root, 'plugin')) === undefined && g(codexCfg) === undefined && g(path.join(home, '.autopilot'), { AUTOPILOT_HOME: path.join(home, '.autopilot') }) === undefined);
  check('project dir: CLAUDE_PROJECT_DIR wins', g(bare, { CLAUDE_PROJECT_DIR: bare }) === path.resolve(bare));
  const link = path.join(tmp, 'link-to-plugin');
  fs.symlinkSync(root, link, process.platform === 'win32' ? 'junction' : 'dir');
  check('project dir: the plugin folder reached through a junction is still excluded', g(link) === undefined, g(link));
  fs.writeFileSync(path.join(bare, 'pyproject.toml'), '');
  check('project dir: other project markers count too (pyproject.toml)', g(bare) === fs.realpathSync.native(bare), g(bare));
}

// ---------- 5. hand-off text when the client cannot show the approval (Codex exec, Cursor)
{
  const { howToAnswerText } = await import('../cli/mcp.js');
  const cli = 'node "/x/bin/autopilot.mjs"';
  const none = { form: false, url: false };
  const p = howToAnswerText('t_1', { isPurchase: true, question: { id: 'q', text: 'pay?', kind: 'approval' }, purchase: { merchant: 'shop.localhost', items: [], total: 189, currency: 'NOK', payment: 'invoice' } }, none, cli);
  check('purchase without elicitation: points to the approval page and `board`, says the agent cannot approve',
    p.includes('approval page') && p.includes(`${cli} board`) && /cannot approve/.test(p) && p.includes('189 NOK at shop.localhost'), p);
  check('purchase text holds no approve command and no token', !/answer\s+t_1\s+approve/.test(p) && !/token=/.test(p), p);
  const a = howToAnswerText('t_1', { isPurchase: false, question: { id: 'q', text: 'risky', kind: 'approval' } }, none, cli);
  check('risky-action approval without a form: the approval page, not "it shows them the prompt again"', a.includes('approval page') && !/prompt again/.test(a), a);
  const f = howToAnswerText('t_1', { isPurchase: false, question: { id: 'q', text: 'risky', kind: 'approval' } }, { form: true, url: false }, cli);
  check('with a form-capable client the prompt route stays (C7)', /prompt again/.test(f), f);
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* a file may still be locked */ }
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
