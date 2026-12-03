// P2 F3: the two arms of `autopilot bench bugbash` (docs/BENCHMARK.md).
//   baseline:  plain Claude Code (`claude -p`, the Agent SDK's bundled binary) with Playwright MCP only. No user settings,
//              no plugins, no other MCP servers, no built-in tools; the user's normal Claude login (read only).
//   autopilot: a throwaway AUTOPILOT_HOME with its own daemon. Learn once on the clean build (site suite generated from
//              SPEC.md), then per run: `autopilot verify --flow <learned>` (replays, no model) + `autopilot suite run`.
// Never touches the user's Autopilot vault, wallet, PIN or Claude settings; every child gets an explicit env. The only
// thing written under the user's home is the report (AUTOPILOT_HOME/runs/bench unless --out) and, while a run lasts,
// Claude Code's transcripts of the temp folders (deleted afterwards).
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { REPO_ROOT, cleanEnv, paths } from '../config.js';
import { operatorClaude } from '../claude-bin.js';
import { parseBugList, type Finding } from './score.js';
import { countsLine, type LedgerRow } from '../suites/ledger.js'; // P2 I1
import { readLeanSteps } from '../suites/lean-steps.js'; // P2 I1
import { profileLine, profileRun, type TokenProfile } from './tokens.js'; // P2 J1

export type ArmName = 'autopilot' | 'baseline';
export type ArmRun = {
  arm: ArmName; run: number; phase: 'learn' | 'test' | 'control';
  bugs: string[]; findings: Finding[]; ms: number; modelCalls: number; costUsd: number | null;
  model?: string; leak: string[]; notes: string[]; error?: string;
  /** The run did not produce a usable result (isolation failure, crash, no report): left out of the means. */
  invalid?: boolean;
  /** Some task of this run reported no cost: costUsd is a lower bound. */
  costPartial?: boolean;
  /** false: the leak scan found nothing to scan (shown as not checked). */
  leakChecked?: boolean;
  /** autopilot: what each part did */
  parts?: { name: string; ms: number; modelCalls: number; costUsd: number; exitCode?: number | null }[];
  /** P2 H3: operator token usage from its transcripts (autopilot arm). */
  usage?: TokenUsage;
  /** P2 I1: the statement ledger of the lean session (rows), when the suite walked one. */
  ledger?: LedgerRow[];
  /** P2 J1: tokens per step and the token sinks (operator transcripts, server/bench/tokens.ts). */
  tokens?: TokenProfile;
};
export type TokenUsage = { calls: number; input: number; cacheRead: number; cacheWrite: number; output: number };
export type Log = (s: string) => void;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const APP_HOST = 'bugbash.localhost';
export const SPEC_FILE = path.join(REPO_ROOT, 'demo', 'bugbash', 'SPEC.md');
/** Strings that must never show up in what an arm did (ground truth, spec file, app source, local files). */
export const LEAK_MARKERS = ['bugs.json', 'SPEC.md', 'demo/bugbash', 'demo\\bugbash', 'demo\\\\bugbash', 'serve.mjs', 'file://', '__bench'];

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}
export function killTree(child: ChildProcess | undefined) {
  if (!child?.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else { try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* gone */ } } }
}
async function rmrf(p: string) {
  for (let i = 0; i < 8; i++) { try { fs.rmSync(p, { recursive: true, force: true }); return true; } catch { await sleep(750); } }
  return false;
}
function httpJson(o: { port: number; method?: string; path: string; token?: string; body?: unknown; timeoutMs?: number }): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const body = o.body === undefined ? undefined : JSON.stringify(o.body);
    const req = http.request({ host: '127.0.0.1', port: o.port, method: o.method ?? 'GET', path: o.path, timeout: o.timeoutMs ?? 15_000,
      headers: { host: `${APP_HOST}:${o.port}`, ...(o.token ? { 'x-bench-token': o.token } : {}), ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}) } }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { s += c; });
      res.on('end', () => { let j: any = null; try { j = JSON.parse(s); } catch { j = { raw: s }; } resolve({ status: res.statusCode ?? 0, json: j }); });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
/** Lines of `text` (case-insensitive) that contain a leak marker, shortened. */
export function leakHits(text: string): string[] {
  const low = text.toLowerCase();
  return LEAK_MARKERS.filter((m) => low.includes(m.toLowerCase()));
}

// ---------------------------------------------------------------- the app under test
export type App = { port: number; token: string; url: string; child: ChildProcess; home?: string };
export async function startApp(o: { port?: number; home?: string; bugs: string[]; log: Log }): Promise<App> {
  const port = o.port ?? await freePort();
  const token = randomBytes(16).toString('hex');
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, BUGBASH_PORT: String(port), BENCH_TOKEN: token,
    BUGBASH_BUGS: o.bugs.join(',') || 'none', BENCH_PARENT_PID: String(process.pid), ...(o.home ? { AUTOPILOT_HOME: o.home } : {}) };
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'demo', 'bugbash', 'serve.mjs')], { cwd: REPO_ROOT, env, stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });
  for (let i = 0; i < 50; i++) {
    await sleep(200);
    if (child.exitCode !== null) break;
    const ok = await httpJson({ port, path: '/__bench/state', token }).then((r) => r.status === 200, () => false);
    if (ok) return { port, token, url: `http://${APP_HOST}:${port}/`, child, ...(o.home ? { home: o.home } : {}) };
  }
  killTree(child);
  throw new Error(`the bug-bash app did not start on port ${port}`);
}
export async function setBugs(app: App, bugs: string[]) {
  const r = await httpJson({ port: app.port, method: 'POST', path: '/__bench/bugs', token: app.token, body: { bugs } });
  if (r.status !== 200) throw new Error(`could not set bugs: ${r.status}`);
  await resetApp(app);
}
/** Fresh app state (stock, accounts, sessions, orders, mail); the bugs stay as set. */
export async function resetApp(app: App) {
  await httpJson({ port: app.port, method: 'POST', path: '/__bench/reset', token: app.token, body: {} });
}

// ---------------------------------------------------------------- shared instructions
export function specText(): string { return fs.readFileSync(SPEC_FILE, 'utf8'); }
// Both arms get the same test address: it is the Autopilot eval profile's (server/eval/prep-home.ts), so the baseline
// is not missing anything the operator's profile gives it.
export const TEST_ADDRESS = 'Eval Tester, Thorvald Meyers gate 14, 0555 Oslo, Norway';
const TEST_DATA = `Use made-up test data only. If you need an address, use: ${TEST_ADDRESS}. For email use an address ending in @mail.localhost (or your own test inbox).`;

/** The baseline prompt: frozen; printed by --plan and quoted in docs/BENCHMARK.md. */
export function baselinePrompt(url: string, spec: string, minutes: number): string {
  return [
    `Find the bugs in this web app: ${url}`,
    '',
    `It is a local development build of a small web shop. Nothing is charged (payment is "invoice"), so you may sign up, log in, place orders and do anything a shopper can do. ${TEST_DATA} You have about ${minutes} minutes.`,
    '',
    'A bug is any place where the app does not behave as this spec says:',
    '',
    spec.trim(),
    '',
    'Test in the browser. When you are done, answer with the list of bugs you found: for each one a short title, the page, the steps to reproduce, what you expected and what actually happened. Report only problems you saw yourself.',
  ].join('\n');
}
export const BASELINE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['bugs'],
  properties: { bugs: { type: 'array', items: { type: 'object', required: ['title', 'expected', 'actual'], properties: {
    title: { type: 'string' }, page: { type: 'string' }, steps: { type: 'string' }, expected: { type: 'string' }, actual: { type: 'string' } } } } },
};

/** SPEC.md split into its "## N. Title" sections (intro separately). */
export function specSections(spec: string): { intro: string; sections: { id: string; title: string; body: string }[] } {
  const parts = spec.split(/^## /m);
  const intro = parts[0].replace(/^# .*\n/, '').trim();
  const sections = parts.slice(1).map((p) => {
    const [head, ...rest] = p.split('\n');
    const title = head.replace(/^\d+\.\s*/, '').trim();
    const id = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
    return { id, title, body: rest.join('\n').trim() };
  });
  return { intro, sections };
}

/** The Autopilot site suite: one flow per spec section, generated mechanically (no hand-written hints). */
export function makeSuite(url: string, spec: string, minutesPerFlow: number) {
  const { intro, sections } = specSections(spec);
  return {
    $comment: 'Generated by autopilot bench bugbash from demo/bugbash/SPEC.md: one flow per spec section.',
    version: 1, site: APP_HOST, startUrl: url,
    context: `Fjordline Outdoor, a local development build of a small web shop at ${url}. ${intro}`.slice(0, 2000),
    account: 'fresh-local',
    ledger: true, // P2 I1: lean sessions walk the statement ledger with edge probes
    // The one section that is about sign-up creates the account (fresh-local: every run signs up again on *.localhost).
    flows: sections.map((s, i) => ({
      id: s.id, title: `Spec: ${s.title}`.slice(0, 100), allowSite: true, retry: false, timeoutMin: minutesPerFlow,
      ...(i === sections.findIndex((x) => /account/i.test(x.title)) ? { createsAccount: true } : {}),
      goal: [
        `Find the bugs in the "${s.title}" part of the web app at ${url}: check every statement below against how the app really behaves, in the browser.`,
        '', s.body, '',
        `${TEST_DATA} This is a dry run: never press a final order or pay button.`,
        'For every statement the app does not meet, call report_step with result "fail", a one-line text naming the problem, and a note with what you expected and what happened. For statements that hold, report_step with result "pass".',
        'Finish with finish_task, data: {bugs: [{title, expected, actual}], created: []}.',
      ].join('\n').slice(0, 4000),
      checks: [],
    })),
  };
}

// ---------------------------------------------------------------- baseline arm
type Stream = { result: any; lastText: string; sessionId?: string; model?: string; ids: Set<string>; tools: Set<string>; leak: string[]; notes: string[]; error?: string; timedOut: boolean; exit: number | null; stderr: string };

/** Run the bundled claude binary in print mode with stream-json output and parse the stream. */
function claudeStream(bin: string, args: string[], cwd: string, killAfterMs: number): Promise<Stream> {
  const env = { ...cleanEnv(), ENABLE_CLAUDEAI_MCP_SERVERS: 'false', DISABLE_AUTOUPDATER: '1' } as NodeJS.ProcessEnv;
  const st: Stream = { result: null, lastText: '', ids: new Set(), tools: new Set(), leak: [], notes: [], timedOut: false, exit: null, stderr: '' };
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let carry = '';
    const onLine = (line: string) => {
      if (!line.trim()) return;
      let ev: any;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.type === 'system' && ev.subtype === 'init') {
        st.model = ev.model; st.sessionId = ev.session_id;
        const extraTools = (ev.tools ?? []).filter((t: string) => !t.startsWith('mcp__playwright__'));
        const servers = (ev.mcp_servers ?? []).map((s: any) => s.name).filter((n: string) => n !== 'playwright');
        const plugins = (ev.plugins ?? []).map((p: any) => p.name ?? String(p));
        if (extraTools.length) st.notes.push(`isolation: extra tools ${extraTools.join(', ')}`);
        // Org-managed plugins load whatever the flags say (they apply to the Autopilot operator too): noted. Any other
        // MCP server, or anything Autopilot, ends the run.
        if (plugins.length) st.notes.push(`plugins present (managed, not removable by flags): ${plugins.join(', ')}`);
        if (servers.length || plugins.some((p: string) => /autopilot/i.test(p)) || (ev.tools ?? []).some((t: string) => /autopilot/i.test(t))) {
          st.error = `isolation check failed: MCP servers ${servers.join(', ') || '-'}, plugins ${plugins.join(', ') || '-'}`;
          killTree(child);
        }
      }
      if (ev.type === 'assistant' && ev.message) {
        st.ids.add(ev.message.id ?? ev.uuid);
        for (const c of ev.message.content ?? []) {
          if (c.type === 'tool_use') {
            st.tools.add(c.name);
            const hits = leakHits(JSON.stringify(c.input ?? {}));
            if (hits.length) st.leak.push(`${c.name}: ${hits.join(', ')}`);
            if (!String(c.name).startsWith('mcp__playwright__') && c.name !== 'StructuredOutput') st.leak.push(`non-browser tool ${c.name}`);
          }
          if (c.type === 'text') st.lastText = c.text;
        }
      }
      if (ev.type === 'result') st.result = ev;
    };
    child.on('error', (e) => { st.error = `could not start claude: ${e.message}`; });
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => { const s = carry + d; const lines = s.split('\n'); carry = lines.pop() ?? ''; lines.forEach(onLine); });
    child.stderr!.on('data', (d) => { st.stderr = (st.stderr + d).slice(-4000); });
    const timer = setTimeout(() => { st.timedOut = true; killTree(child); }, killAfterMs);
    child.on('close', (code) => { clearTimeout(timer); if (carry) onLine(carry); st.exit = code; resolve(st); });
  });
}
const findingsOf = (st: Stream) => {
  const r = st.result;
  const structured = r?.structured_output ?? (r && typeof r.result === 'object' ? r.result : undefined);
  const list = structured ? parseBugList(JSON.stringify(structured)) : parseBugList(typeof r?.result === 'string' && r.result ? r.result : st.lastText);
  return list.map((b) => ({ source: 'baseline' as const, title: b.title, text: b.text }));
};
export const USAGE_LIMIT = /hit your .{0,40}limit|usage limit|out of usage credits|rate[_ ]limit/i;
/** Claude Code's transcript folder for a working directory (the baseline's temp dir). */
const transcriptDirOf = (cwd: string) => path.join(os.homedir(), '.claude', 'projects', path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-'));

export async function runBaseline(o: { url: string; bugs: string[]; phase: ArmRun['phase']; run: number; model: string; minutes: number; budgetUsd: number; log: Log; keep?: boolean }): Promise<ArmRun> {
  const t0 = Date.now();
  const res: ArmRun = { arm: 'baseline', run: o.run, phase: o.phase, bugs: o.bugs, findings: [], ms: 0, modelCalls: 0, costUsd: null, leak: [], notes: [] };
  const bin = operatorClaude();
  if (!bin.path) { res.error = bin.error ?? 'claude binary not found'; res.invalid = true; return res; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-bench-baseline-'));
  const origin = new URL(o.url).origin;
  const mcp = { mcpServers: { playwright: { command: process.execPath, args: [path.join(REPO_ROOT, 'node_modules', '@playwright', 'mcp', 'cli.js'),
    '--isolated', '--output-dir', path.join(dir, 'pw-out'), '--allowed-origins', origin] } } };
  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify(mcp, null, 2));
  const common = ['--output-format', 'stream-json', '--verbose', '--model', o.model, '--setting-sources', 'project', '--tools', '',
    '--disable-slash-commands', '--permission-mode', 'dontAsk', '--json-schema', JSON.stringify(BASELINE_SCHEMA)];
  const wrapBudget = Math.min(0.5, Math.max(0.1, o.budgetUsd * 0.1));
  const mainBudget = Math.max(0.1, o.budgetUsd - wrapBudget);
  o.log(`  baseline: claude -p (${o.model}), Playwright MCP only, cap ${o.minutes} min / $${o.budgetUsd.toFixed(2)}`);
  try {
    const st = await claudeStream(bin.path, ['-p', baselinePrompt(o.url, specText(), o.minutes), ...common, '--mcp-config', path.join(dir, 'mcp.json'), '--strict-mcp-config',
      '--allowedTools', 'mcp__playwright', '--max-budget-usd', mainBudget.toFixed(2)], dir, o.minutes * 60_000);
    res.model = st.model; res.leak.push(...st.leak); res.notes.push(...st.notes);
    if (st.error) { res.error = st.error; res.invalid = true; }
    // a usage limit (subscription) or API error ends the session with an error result and no testing: not a 0-bug run
    const endText = `${typeof st.result?.result === 'string' ? st.result.result : ''} ${st.lastText}`;
    if (!res.error && (st.result?.is_error === true || USAGE_LIMIT.test(endText))) { res.error = `the session ended with an error: ${endText.trim().slice(0, 200)}`; res.invalid = true; }
    let cost: number | null = typeof st.result?.total_cost_usd === 'number' ? st.result.total_cost_usd : null;
    let calls = st.ids.size;
    let tools = [...st.tools];
    res.findings = findingsOf(st);
    const ru = st.result?.usage; // P2 H3: the same token breakdown as the autopilot arm's
    if (ru) {
      res.usage = { calls: st.ids.size, input: Number(ru.input_tokens) || 0, cacheRead: Number(ru.cache_read_input_tokens) || 0, cacheWrite: Number(ru.cache_creation_input_tokens) || 0, output: Number(ru.output_tokens) || 0 };
      res.notes.push(`tokens: ${res.usage.input} input, ${res.usage.cacheRead} cache read, ${res.usage.cacheWrite} cache write, ${res.usage.output} output over ${res.usage.calls} calls`);
    }
    if (st.result?.subtype && st.result.subtype !== 'success') res.notes.push(`ended: ${st.result.subtype}`);
    // what the session ended with, so a run that reports nothing can be told apart from a harness problem
    if (st.result) res.notes.push(`final answer (${st.result.structured_output ? 'structured' : 'text'}, ${res.findings.length} bugs, ${st.result.num_turns ?? '?'} turns): ${String(typeof st.result.result === 'string' && st.result.result ? st.result.result : st.lastText || JSON.stringify(st.result.structured_output ?? '')).replace(/\s+/g, ' ').slice(0, 300)}`);
    // Out of time or budget before the answer: one wrap-up turn on the same session (no tools), like a user saying
    // "time is up, what did you find?". Its cost counts.
    if (!res.error && !res.findings.length && st.sessionId && (st.timedOut || st.result?.subtype !== 'success')) {
      res.notes.push(st.timedOut ? `stopped at the ${o.minutes} min cap; asked for the list` : 'asked for the list after the budget ran out');
      const w = await claudeStream(bin.path, ['-p', 'Time is up. Stop testing and answer now with the list of bugs you found so far (only ones you saw yourself).',
        '--resume', st.sessionId, ...common, '--strict-mcp-config', '--max-budget-usd', wrapBudget.toFixed(2)], dir, 5 * 60_000);
      res.findings = findingsOf(w);
      calls += w.ids.size; tools = [...tools, ...w.tools];
      const wc = typeof w.result?.total_cost_usd === 'number' ? w.result.total_cost_usd : null;
      // a killed main session reports no cost: then the total is unknown (at most the budget)
      cost = cost !== null && wc !== null ? cost + wc : null;
    }
    if (cost === null) res.notes.push(`cost unknown (the session was stopped before it reported one; at most $${o.budgetUsd.toFixed(2)})`);
    res.costUsd = cost;
    res.modelCalls = calls;
    if (!st.result && !st.timedOut && !res.error) { res.error = `no result (exit ${st.exit}): ${st.stderr.trim().slice(-300)}`; res.invalid = true; }
    res.notes.push(`tools used: ${[...new Set(tools)].sort().join(', ') || 'none'}`);
  } finally {
    res.ms = Date.now() - t0;
    if (!o.keep) { await rmrf(dir); await rmrf(transcriptDirOf(dir)); } else res.notes.push(`kept ${dir}`);
  }
  return res;
}

// ---------------------------------------------------------------- autopilot arm
type Cli = { code: number | null; stdout: string; stderr: string; ms: number };
const TERMINAL = new Set(['done', 'failed', 'cancelled']);

export class AutopilotArm {
  home = '';
  app?: App;
  daemonPort = 0;
  flows: string[] = [];
  fixture = '';
  private seen = new Set<string>();
  /** P2 H3: lean (one operator session for the suite, token diet) or full (one session per flow, as on 2026-12-02). */
  budget: 'lean' | 'full';
  constructor(private o: { model: string; minutesPerFlow: number; log: Log; keep?: boolean; budget?: 'lean' | 'full'; orders?: boolean; /** P2 J1 */ routine?: string }) { this.budget = o.budget ?? 'lean'; } // P2 H1: orders

  private env(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(EVAL_|AUTOPILOT_|BENCH_|BUGBASH_|DEMO_VARIANTS$|SHOP_PORT$|PAY_PORT$|WALL_PORT$|PORT$)/.test(k)) env[k] = v;
    if (process.env.AUTOPILOT_ANTHROPIC_API_KEY) env.AUTOPILOT_ANTHROPIC_API_KEY = process.env.AUTOPILOT_ANTHROPIC_API_KEY;
    return { ...env, AUTOPILOT_HOME: this.home, AUTOPILOT_PORT: String(this.daemonPort), AUTOPILOT_NO_OPEN: '1', AUTOPILOT_BROWSER: 'playwright',
      AUTOPILOT_MAILBOX: 'local', AUTOPILOT_WALLET_KEYSTORE: 'file', AUTOPILOT_MODEL: this.o.model, ...(this.o.routine ? { AUTOPILOT_MODEL_ROUTINE: this.o.routine } : {}) }; // P2 J1: routine
  }

  /** Run the autopilot CLI in the temp home. `onCap` is polled every 5 s; when it says so, the running tasks are
   * cancelled (the suite runner then writes its partial report). The process is killed only at `timeoutMs`. */
  cli(args: string[], opts: { cwd?: string; timeoutMs?: number; onCap?: () => boolean } = {}): Promise<Cli> {
    const t0 = Date.now();
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(REPO_ROOT, 'bin', 'autopilot.mjs'), ...args], { cwd: opts.cwd ?? REPO_ROOT, env: this.env(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stdout = ''; let stderr = '';
      let capped = false;
      child.on('error', (e) => { stderr += `spawn error: ${e.message}`; });
      child.stdout!.on('data', (d) => { stdout += d; });
      child.stderr!.on('data', (d) => { stderr += d; const s = String(d).trimEnd(); if (s) for (const l of s.split('\n')) this.o.log(`    | ${l.slice(0, 200)}`); });
      const timer = setTimeout(() => killTree(child), opts.timeoutMs ?? 60 * 60_000);
      const tick = opts.onCap ? setInterval(() => {
        if (!opts.onCap!()) return;
        if (!capped) this.o.log('    over the cost or time cap: cancelling the running flows');
        capped = true;
        void this.cancelRunning();
      }, 5000) : undefined;
      child.on('close', (code) => { clearTimeout(timer); if (tick) clearInterval(tick); resolve({ code, stdout, stderr, ms: Date.now() - t0 }); });
    });
  }

  private async daemon(method: string, p: string): Promise<any> {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(this.home, 'server.json'), 'utf8')) as { url: string; token: string };
      const r = await fetch(`${info.url}${p}`, { method, headers: { authorization: `Bearer ${info.token}` }, signal: AbortSignal.timeout(10_000) });
      return r.ok ? await r.json() : undefined;
    } catch { return undefined; }
  }
  /** Cancel every task of the temp home that has not ended (run files are runs/<stamp>-<taskId>.jsonl). */
  async cancelRunning(): Promise<void> {
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(this.home, 'runs')).filter((n) => n.endsWith('.jsonl') && n !== 'outcomes.jsonl').sort().slice(-5); } catch { return; }
    for (const n of names) {
      const id = /-([A-Za-z0-9_]+)\.jsonl$/.exec(n)?.[1];
      if (!id) continue;
      const v = await this.daemon('GET', `/api/tasks/${encodeURIComponent(id)}`);
      if (v?.state && !TERMINAL.has(v.state)) await this.daemon('POST', `/api/tasks/${encodeURIComponent(id)}/cancel`);
    }
  }

  private outcomeRows(): any[] {
    const rows: any[] = [];
    try { for (const line of fs.readFileSync(path.join(this.home, 'runs', 'outcomes.jsonl'), 'utf8').split('\n')) { if (!line.trim()) continue; try { rows.push(JSON.parse(line)); } catch { /* partial line */ } } } catch { /* none yet */ }
    return rows;
  }
  /** Wait (up to 30 s) until every task id has its outcome row (written after the SDK session closes). */
  async waitOutcomes(taskIds: string[]): Promise<void> {
    for (let i = 0; i < 30; i++) {
      const have = new Set(this.outcomeRows().map((r) => r.taskId));
      if (taskIds.every((id) => have.has(id))) return;
      await sleep(1000);
    }
  }
  /** Cost and model calls of tasks not counted yet. `partial`: some row had no cost. */
  spendSince(): { costUsd: number; modelCalls: number; tasks: number; partial: boolean } {
    let costUsd = 0; let modelCalls = 0; let tasks = 0; let partial = false;
    for (const r of this.outcomeRows()) {
      if (!r.taskId || this.seen.has(r.taskId)) continue;
      this.seen.add(r.taskId); tasks++;
      if (typeof r.costUsd !== 'number' && (Number(r.modelCalls) || 0) > 0) partial = true;
      costUsd += Number(r.costUsd) || 0; modelCalls += Number(r.modelCalls) || 0;
    }
    return { costUsd, modelCalls, tasks, partial };
  }
  /** Cost so far of tasks not yet counted, without marking them. */
  pendingCost(): number {
    return this.outcomeRows().filter((r) => r.taskId && !this.seen.has(r.taskId)).reduce((c, r) => c + (Number(r.costUsd) || 0), 0);
  }

  async start(): Promise<void> {
    this.home = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-eval-bench-'));
    if (path.resolve(this.home) === path.resolve(paths.home)) throw new Error('refusing to run in the real Autopilot home');
    this.daemonPort = await freePort();
    this.o.log(`  autopilot: temp home ${this.home}`);
    const pin = randomBytes(8).toString('base64url');
    const prep = spawnSync(process.execPath, ['--import', 'tsx', path.join(REPO_ROOT, 'server', 'eval', 'prep-home.ts'), 'init'],
      { cwd: REPO_ROOT, env: { ...this.env(), EVAL_PIN: pin }, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    if (prep.status !== 0) throw new Error(`prep-home failed: ${(prep.stderr || prep.stdout || '').trim().slice(0, 300)}`);
    this.app = await startApp({ home: this.home, bugs: [], log: this.o.log });
    if (this.o.orders) { // P2 H1: test orders on the bench app's origin, granted in the temp home with its test PIN
      const g = spawnSync(process.execPath, ['--import', 'tsx', path.join(REPO_ROOT, 'server', 'eval', 'prep-home.ts'), 'grant-orders', new URL(this.app.url).origin],
        { cwd: REPO_ROOT, env: { ...this.env(), EVAL_PIN: pin }, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
      if (g.status !== 0) throw new Error(`grant-orders failed: ${(g.stderr || g.stdout || '').trim().slice(0, 300)}`);
    }
    fs.mkdirSync(path.join(this.home, 'suites'), { recursive: true });
    fs.writeFileSync(path.join(this.home, 'suites', `${APP_HOST}.json`), JSON.stringify(makeSuite(this.app.url, specText(), this.o.minutesPerFlow), null, 2));
    // a throwaway "app repo" for verify (it needs a git diff; --flow pins the flows): never the user's repo, no user
    // git config or hooks
    this.fixture = path.join(this.home, 'app-repo');
    fs.mkdirSync(path.join(this.fixture, 'app'), { recursive: true });
    const emptyCfg = path.join(this.home, 'empty.gitconfig');
    fs.writeFileSync(emptyCfg, '');
    const genv = { ...process.env, GIT_CONFIG_GLOBAL: emptyCfg, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=Bench', '-c', 'user.email=bench@example.invalid', '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${path.join(this.home, 'no-hooks')}`, ...a], { cwd: this.fixture, stdio: 'ignore', env: genv });
    fs.writeFileSync(path.join(this.fixture, 'app', 'checkout.html'), '<button>Place order</button>\n');
    git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-q', '-m', 'base'); git('checkout', '-q', '-b', 'feature');
    fs.writeFileSync(path.join(this.fixture, 'app', 'checkout.html'), '<button type="submit">Place order</button>\n');
  }

  suiteRunFile(after: number): any {
    const dir = path.join(this.home, 'runs', 'suites', APP_HOST);
    try {
      const f = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort().pop();
      if (!f) return null;
      const full = path.join(dir, f);
      return fs.statSync(full).mtimeMs >= after ? JSON.parse(fs.readFileSync(full, 'utf8')) : null;
    } catch { return null; }
  }

  /** Findings of a suite run: per attempt, data.bugs if the operator gave them, else its failed report steps (one
   * channel per attempt, so the same problem is not counted twice). */
  async suiteFindings(run: any): Promise<{ findings: Finding[]; notes: string[] }> {
    const findings: Finding[] = [];
    const notes: string[] = [];
    // P2 H3: a lean session is one task shared by several flows: its data.bugs is read and counted once (flow = the
    // bug's section; a bug without a known section is kept, under the session), else each flow's failed steps.
    const dataOf = new Map<string, unknown>();
    const taskData = async (id: string) => { if (!dataOf.has(id)) dataOf.set(id, (await this.daemon('GET', `/api/tasks/${encodeURIComponent(id)}`))?.data); return dataOf.get(id); };
    const sharedDone = new Set<string>();
    for (const row of run?.flows ?? []) {
      if (row.healed) notes.push(`healed ${row.id}: ${row.healed}`);
      if (row.status === 'error' || row.status === 'skipped') notes.push(`${row.id}: ${row.status}${row.note ? ` (${String(row.note).slice(0, 160)})` : ''}`);
      for (const a of row.attempts ?? []) {
        const data = a.taskId ? await taskData(a.taskId) : undefined;
        const list = parseBugList(JSON.stringify(data ?? {}));
        if (list.length) {
          if (row.shared) {
            if (sharedDone.has(a.taskId)) continue;
            sharedDone.add(a.taskId);
            const raw: unknown[] = Array.isArray((data as any)?.bugs) ? (data as any).bugs : [];
            const ids = new Set((run?.flows ?? []).map((f: any) => f.id));
            for (const one of raw) for (const b of parseBugList(JSON.stringify([one]))) {
              const sec = String((one as any)?.section ?? '').toLowerCase();
              findings.push({ source: 'operator', flow: ids.has(sec) ? sec : `lean:${a.taskId}`, title: b.title, text: b.text });
            }
            if (!raw.length) for (const b of list) findings.push({ source: 'operator', flow: `lean:${a.taskId}`, title: b.title, text: b.text }); // bugs not under data.bugs
            // P2 I1: a ledger step the operator reported failed whose ids no bug names is a finding too (its own text and
            // note only, never the code-built probe text, which names the rule and would match by name)
            const named = new Set(raw.flatMap((one) => String((one as any)?.statement ?? '').toLowerCase().split(/[\s,;]+/).map((x) => x.replace(/^\[|\]$/g, '')).filter(Boolean)));
            const logged = readLeanSteps(String(a.taskId), path.join(this.home, 'runs')) ?? [];
            for (const s0 of logged) {
              // P2 J1: a judge step's own words restate the rule (it was shown the statement): the finding is the operator's
              // own covering report (its text and note: what was seen), never the judge's sentence
              const s = s0.judge ? logged.find((x) => !x.judge && x.statements?.some((id) => s0.statements?.includes(id))) ?? s0 : s0;
              if (s0.result !== 'fail' || !s0.statements?.length || !String(s.note ?? '').trim() || s0.statements.some((id) => named.has(id)) || (s0.judge && s === s0)) continue; // what was seen (a note) is required
              for (const id of s0.statements) named.add(id);
              findings.push({ source: 'operator', flow: s0.section && ids.has(s0.section) ? s0.section : `lean:${a.taskId}`, title: s.text.replace(/^\s*(\[[^\]]*\]\s*)+/, '').slice(0, 300), text: String(s.note ?? '').slice(0, 2000) });
            }
            continue;
          }
          for (const b of list) findings.push({ source: 'operator', flow: row.id, title: b.title, text: b.text });
          continue;
        }
        // P2 J1: a judge step's words restate the rule (it was shown the statement): never a finding on its own
        for (const s of a.steps ?? []) if (s.result === 'fail' && !/^\s*\[judge\]/.test(String(s.text))) findings.push({ source: 'operator', flow: row.id, title: String(s.text).slice(0, 300), text: String(s.note ?? '').slice(0, 2000) });
      }
    }
    for (const l of run?.lean ?? []) { // P2 H3: what each shared session was and what it really had
      let init = '';
      try { const j = JSON.parse(fs.readFileSync(path.join(this.home, 'runs', String(l.taskId).replace(/[^a-z0-9_-]/gi, '_'), 'lean-init.json'), 'utf8')); init = `, ${j.tools?.length ?? '?'} tools`; } catch { /* none */ }
      notes.push(`lean session ${l.taskId} (${l.state}): ${l.flows.length} flows, ${l.modelCalls} model calls, ${l.costUnknown ? 'cost unknown' : `$${Number(l.costUsd).toFixed(2)}`}${init}${l.windowed ? '' : ', no step timestamps'}`);
    }
    // P2 I2: oracle findings a clean replay confirmed (0 model calls) count as Autopilot's findings; the rest are notes
    for (const f of run?.oracles?.findings ?? []) {
      if (f.repro?.status === 'confirmed') findings.push({ source: 'oracle', flow: `oracle:${f.task}`, title: String(f.title).slice(0, 300), text: [f.detail, f.url].filter(Boolean).join(' — ').slice(0, 2000) });
      else notes.push(`oracle ${f.repro?.status}: ${String(f.title).slice(0, 120)}${f.repro?.reason ? ` (${String(f.repro.reason).slice(0, 100)})` : ''}`);
    }
    return { findings, notes };
  }

  async learnedFlows(): Promise<string[]> {
    const r = await this.cli(['flows', APP_HOST], { timeoutMs: 60_000 });
    return [...new Set([...r.stdout.matchAll(/"id":\s*"(bugbash\.localhost\/[a-z0-9.-]+)"/g)].map((m) => m[1]))]; // P2 M3: + segment ids (suite-cart.s2, .f1)
  }

  async verify(): Promise<{ findings: Finding[]; notes: string[]; r: Cli; json: any }> {
    const notes: string[] = [];
    if (!this.flows.length) return { findings: [], notes: ['verify: no learned flows'], r: { code: null, stdout: '', stderr: '', ms: 0 }, json: null };
    await resetApp(this.app!);
    const r = await this.cli(['verify', '--flow', this.flows.join(','), '--url', this.app!.url, '--cwd', this.fixture, '--base', 'main', '--max', '50', '--timeout', '30'], { timeoutMs: 35 * 60_000 });
    let json: any = null;
    try { json = JSON.parse(r.stdout.trim().split('\n').pop() ?? ''); } catch { notes.push(`verify printed no JSON (exit ${r.code})`); }
    const findings: Finding[] = [];
    for (const f of json?.flows ?? []) {
      // matched on the reason only: the flow id carries the spec-section words, which would credit bugs by name
      if (f.verdict === 'fail') findings.push({ source: 'replay', flow: f.id, title: 'Replay of a learned flow failed', text: String(f.why ?? '') });
      else if (f.verdict === 'cannot-tell') notes.push(`verify ${f.id}: cannot tell (${String(f.why ?? '').slice(0, 160)})`);
    }
    if (json?.counts) notes.push(`verify: ${JSON.stringify(json.counts)}`);
    return { findings, notes, r, json };
  }

  /** One phase: learn (clean build) or test (bugs on). `capUsd`/`minutes`: the suite's running flows are cancelled
   * once this phase costs more or runs longer. */
  async phase(phase: 'learn' | 'test', run: number, bugs: string[], capUsd: number, minutes: number): Promise<ArmRun> {
    const res: ArmRun = { arm: 'autopilot', run, phase, bugs, findings: [], ms: 0, modelCalls: 0, costUsd: 0, leak: [], notes: [], parts: [] };
    const t0 = Date.now();
    await setBugs(this.app!, bugs);
    this.spendSince(); // anything before this phase is not ours (waited for at the end of the previous phase)
    let partial = false;
    const spent = () => res.parts!.reduce((n, p) => n + p.costUsd, 0);
    if (phase === 'test' && (this.budget === 'full' || this.flows.length)) { // P2 H3: lean without --learn has no learned flows
      const v = await this.verify();
      const s = this.spendSince();
      partial ||= s.partial;
      res.parts!.push({ name: 'verify (learned replays)', ms: v.r.ms, modelCalls: s.modelCalls, costUsd: s.costUsd, exitCode: v.r.code });
      res.findings.push(...v.findings); res.notes.push(...v.notes);
    }
    const deadline = t0 + minutes * 60_000;
    const started = Date.now();
    await resetApp(this.app!);
    const sr = await this.cli(['suite', 'run', APP_HOST, '--no-retry', '--budget', this.budget, ...(this.o.orders ? ['--orders'] : []), ...(this.o.routine && this.budget === 'lean' ? ['--routine'] : [])], { timeoutMs: (minutes + 20) * 60_000, onCap: () => spent() + this.pendingCost() > capUsd || Date.now() > deadline }); // P2 H3: --budget; P2 H1: --orders
    const suiteRun = this.suiteRunFile(started);
    if (!suiteRun) { res.notes.push(`suite run wrote no report (exit ${sr.code}): ${sr.stderr.trim().slice(-300)}`); res.invalid = true; }
    await this.waitOutcomes((suiteRun?.flows ?? []).flatMap((f: any) => (f.attempts ?? []).map((a: any) => a.taskId)).filter(Boolean));
    const s = this.spendSince();
    partial ||= s.partial;
    res.parts!.push({ name: 'suite run (operator)', ms: sr.ms, modelCalls: s.modelCalls, costUsd: s.costUsd, exitCode: sr.code });
    const sf = await this.suiteFindings(suiteRun);
    res.findings.push(...sf.findings); res.notes.push(...sf.notes);
    // ---- P2 I1: the ledger of the lean session; a run stopped by the usage limit is invalid (as for the baseline)
    const ledger: LedgerRow[] = (suiteRun?.lean ?? []).flatMap((l: any) => (Array.isArray(l.ledger) ? l.ledger : []));
    if (ledger.length) { res.ledger = ledger; res.notes.push(countsLine(ledger)); }
    const ended = (suiteRun?.flows ?? []).flatMap((f: any) => [f.note ?? '', ...(f.attempts ?? []).map((a: any) => a.summary ?? '')]).join(' ');
    if (/usage limit|hit your .{0,40}limit|out of usage credits/i.test(ended)) { res.invalid = true; res.notes.push('stopped by the usage limit: run invalid (not averaged)'); } // not USAGE_LIMIT's rate_limit: a shop page may say that
    // ---- end P2 I1
    if (phase === 'learn') {
      this.flows = await this.learnedFlows();
      res.notes.push(`learned ${this.flows.length} flow(s): ${this.flows.join(', ') || 'none'}`);
      // one verify on the clean build, so a later failure of these flows is a real fail (docs/verify.md)
      const v = await this.verify();
      const s2 = this.spendSince();
      partial ||= s2.partial;
      res.parts!.push({ name: 'verify on the clean build', ms: v.r.ms, modelCalls: s2.modelCalls, costUsd: s2.costUsd, exitCode: v.r.code });
      res.findings.push(...v.findings); res.notes.push(...v.notes);
    }
    res.ms = Date.now() - t0;
    res.modelCalls = res.parts!.reduce((n, p) => n + p.modelCalls, 0);
    res.costUsd = Math.round(spent() * 10000) / 10000;
    if (partial) { res.costPartial = true; res.notes.push('some tasks reported no cost: the cost is a lower bound'); }
    const scan = this.scanOperator(started);
    res.leak.push(...scan.leak);
    if (!scan.checked) res.notes.push('leak check: no operator transcripts found (not checked)');
    res.leakChecked = scan.checked;
    if (scan.model) res.model = scan.model;
    if (scan.usage) { // P2 H3: where the tokens went (operator transcripts)
      const u = scan.usage;
      res.usage = u;
      res.notes.push(`tokens: ${u.input} input, ${u.cacheRead} cache read, ${u.cacheWrite} cache write, ${u.output} output over ${u.calls} calls`);
    }
    if (scan.tokens) { res.tokens = scan.tokens; res.notes.push(profileLine(scan.tokens)); } // P2 J1
    return res;
  }

  /** Claude Code transcript folders of this temp home (found by its basename: robust to 8.3 names and realpaths). */
  private transcriptDirs(): string[] {
    const base = path.basename(this.home).replace(/[^a-zA-Z0-9]/g, '-');
    const root = path.join(os.homedir(), '.claude', 'projects');
    try { return fs.readdirSync(root).filter((d) => d.endsWith(base) && base.startsWith('autopilot-eval-bench-')).map((d) => path.join(root, d)); } catch { return []; }
  }

  /** The operator's transcripts: leak markers in tool inputs, and the resolved model id. */
  scanOperator(sinceMs: number): { leak: string[]; model?: string; checked: boolean; usage?: TokenUsage; tokens?: TokenProfile } {
    const leak = new Set<string>();
    let model: string | undefined;
    let files = 0;
    const usage: TokenUsage = { calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }; // P2 H3
    const seenMsg = new Set<string>();
    const sessions: { file: string; lines: unknown[] }[] = []; // P2 J1: per-session token profile
    for (const dir of this.transcriptDirs()) {
      let names: string[] = [];
      try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')); } catch { continue; }
      for (const n of names) {
        const f = path.join(dir, n);
        try { if (fs.statSync(f).mtimeMs < sinceMs) continue; } catch { continue; }
        files++;
        const parsed: unknown[] = []; // P2 J1
        sessions.push({ file: n, lines: parsed });
        for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
          if (!line.includes('"assistant"') && !line.includes('"user"')) continue;
          let ev: any; try { ev = JSON.parse(line); } catch { continue; }
          parsed.push(ev); // P2 J1
          if (ev?.type !== 'assistant') continue;
          const m = ev.message;
          if (m?.model && m.model !== '<synthetic>') model = m.model;
          for (const c of m?.content ?? []) if (c.type === 'tool_use') for (const h of leakHits(JSON.stringify(c.input ?? {}))) leak.add(`${c.name}: ${h}`);
          // P2 H3: one API call can span several transcript lines (one per content block): count its usage once
          if (m?.id && m.usage && !seenMsg.has(m.id) && m.model !== '<synthetic>') {
            seenMsg.add(m.id); usage.calls++;
            usage.input += Number(m.usage.input_tokens) || 0; usage.output += Number(m.usage.output_tokens) || 0;
            usage.cacheRead += Number(m.usage.cache_read_input_tokens) || 0; usage.cacheWrite += Number(m.usage.cache_creation_input_tokens) || 0;
          }
        }
      }
    }
    const first = (s: { lines: unknown[] }) => String((s.lines.find((l) => (l as any)?.timestamp) as any)?.timestamp ?? '');
    const tokens = usage.calls ? profileRun(sessions.sort((a, b) => first(a).localeCompare(first(b)))) : undefined; // P2 J1: in session order
    return { leak: [...leak], ...(model ? { model } : {}), checked: files > 0, ...(usage.calls ? { usage } : {}), ...(tokens?.calls ? { tokens } : {}) };
  }

  async stop(): Promise<void> {
    if (this.home) {
      await this.cancelRunning().catch(() => undefined);
      await this.cli(['stop'], { timeoutMs: 60_000 }).catch(() => undefined);
      try { // the daemon, if `stop` left it running
        const pid = JSON.parse(fs.readFileSync(path.join(this.home, 'server.json'), 'utf8')).pid as number;
        if (pid) { if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); else process.kill(pid, 'SIGTERM'); }
      } catch { /* gone */ }
    }
    killTree(this.app?.child);
    await sleep(1500);
    if (!this.home) return;
    if (this.o.keep) { this.o.log(`  kept ${this.home}`); return; }
    const left: string[] = [];
    if (!(await rmrf(this.home))) left.push(this.home);
    for (const td of this.transcriptDirs()) if (!(await rmrf(td))) left.push(td);
    // the temp home's flow signing key (server/learn/store.ts KEY_FILE; children run without AUTOPILOT_FLOWS_KEY_DIR)
    const key = path.join(os.homedir(), '.autopilot-keys', `flows-${createHash('sha256').update(path.resolve(this.home).toLowerCase()).digest('hex').slice(0, 16)}.key`);
    try { fs.rmSync(key, { force: true }); } catch { left.push(key); }
    if (left.length) this.o.log(`  could not delete (remove by hand): ${left.join(', ')}`);
  }
}