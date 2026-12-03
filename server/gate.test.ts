// Plain script: npx tsx server/gate.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { createGate } from './gate.js';
import { createRedactor } from './redact.js';
import { captureSecret, storeSecret } from './secrets.js';
import type { ApprovalRequest, ApprovalResult, Bus, GateContext, Task, TaskControl } from './types.js';
import type { RecordedEvent } from '../contracts/events.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap-gate-')));
const home = path.join(tmp, 'home');
const proj = path.join(tmp, 'proj');
fs.mkdirSync(home); fs.mkdirSync(proj);

let failures = 0;
function check(name: string, cond: boolean, extra?: unknown) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`);
  if (!cond) failures++;
}

// ---------- fakes ----------
const approvals: ApprovalRequest[] = [];
let nextDecision: ApprovalResult = { decision: 'approved' };
let scopes: string[] = [];
const backlog: RecordedEvent[] = [{ t: 'frame', jpegBase64: 'FRAME1', ts: 1 }];
const bus: Bus = { emit() {}, subscribe: () => () => {}, backlog: () => backlog };

function makeCtl(over: Partial<Task> = {}): TaskControl {
  const task: Task = { id: 't1', goal: 'g', source: 'user', kind: 'delegated', state: 'running', createdAt: 0, domains: [], projectDir: proj, ...over };
  return {
    task,
    setState() {}, ask: async () => '', finish() {}, fail() {}, addDomain() {},
    approve: async (req) => { approvals.push(req); return nextDecision; },
    scopes: () => scopes,
    signal: new AbortController().signal,
  };
}

let ctx: GateContext = { home, ctl: makeCtl(), careful: false, bus };
const gate = createGate(() => ctx);
const opts = (server?: { name: string; source: string }) =>
  ({ signal: new AbortController().signal, toolUseID: 'x', requestId: 'r', mcpServer: server }) as Parameters<typeof gate>[2];
const chrome = { name: 'claude-in-chrome', source: 'dynamic' };
const call = (tool: string, input: Record<string, unknown>, server?: { name: string; source: string }) =>
  gate(tool, input, opts(server)) as Promise<PermissionResult>;
async function expectRes(name: string, p: () => Promise<PermissionResult>, behavior: 'allow' | 'deny', approvalsDelta?: number) {
  const before = approvals.length;
  const r = await p();
  const okB = r.behavior === behavior;
  const okA = approvalsDelta === undefined || approvals.length - before === approvalsDelta;
  check(name, okB && okA, { r, approvals: approvals.length - before });
  return r;
}

// ---------- gate ----------
await expectRes('chrome navigate allowed', () => call('mcp__claude-in-chrome__navigate', { url: 'https://cardshop.example/cards' }, chrome), 'allow', 0);
await expectRes('chrome screenshot allowed', () => call('mcp__claude-in-chrome__computer', { action: 'screenshot' }, chrome), 'allow', 0);
await expectRes('chrome scroll allowed', () => call('mcp__claude-in-chrome__computer', { action: 'scroll', coordinate: [1, 2] }, chrome), 'allow', 0);
await expectRes('non-risky click, careful off → allow', () => call('mcp__claude-in-chrome__computer', { action: 'left_click', action_summary: 'Opens the Filters menu' }, chrome), 'allow', 0);

ctx = { ...ctx, careful: true };
// P2 E2 (A10): Strict mode no longer asks for reversible clicks such as "Add to cart"; other clicks still ask
await expectRes('careful: reversible "Add to cart" click → no approval', () => call('mcp__claude-in-chrome__computer', { action: 'left_click', action_summary: 'Clicks “Add to cart”' }, chrome), 'allow', 0);
await expectRes('careful: left_click → approval', () => call('mcp__claude-in-chrome__computer', { action: 'left_click', action_summary: 'Clicks “Continue”' }, chrome), 'allow', 1);
const last = approvals.at(-1)!;
check('careful approval: domain in action, frame attached (P2 M5: a blind "Continue" asks with high risk, says the page cannot be checked)', last.risk === 'high' && /cannot check this page/.test(last.action) && last.action.includes('cardshop.example') && last.frame === 'FRAME1', last);
ctx = { ...ctx, careful: false };

await expectRes('risky click without scope → approval', () => call('mcp__claude-in-chrome__computer', { action: 'left_click', action_summary: 'Clicks the Submit form button' }, chrome), 'allow', 1);
check('risky approval risk=high (P2 M5: blind money-like click)', approvals.at(-1)!.risk === 'high');
nextDecision = { decision: 'denied' };
const den = await expectRes('risky click denied → deny', () => call('mcp__claude-in-chrome__computer', { action: 'left_click', action_summary: 'Bekreft endring' }, chrome), 'deny', 1);
check('deny message tells what to do', den.behavior === 'deny' && /request_approval|ask_user/.test(den.message));
nextDecision = { decision: 'approved' };
scopes = ['site:cardshop.example'];
await expectRes('P2 M5: blind "Submit" click with a site scope still asks (no scope covers a possible pay step)', () => call('mcp__claude-in-chrome__computer', { action: 'left_click', action_summary: 'Clicks Submit' }, chrome), 'allow', 1);
await expectRes('risky (non-money) blind click with scope → allow', () => call('mcp__claude-in-chrome__computer', { action: 'left_click', action_summary: 'Clicks Delete draft' }, chrome), 'allow', 0);
scopes = [];

nextDecision = { decision: 'edited', finalText: 'Hei, er kortet ledig?' };
const typed = await expectRes('risky type edited → updatedInput text replaced', () => call('mcp__claude-in-chrome__computer', { action: 'type', text: 'Send me the card' }, chrome), 'allow', 1);
check('edited text applied', typed.behavior === 'allow' && typed.updatedInput?.text === 'Hei, er kortet ledig?' && approvals.at(-1)!.draft === 'Send me the card');
nextDecision = { decision: 'approved' };
await expectRes('playwright evaluate always risky → approval', () => call('mcp__playwright__browser_evaluate', { function: '() => 1' }, { name: 'playwright', source: 'user' }), 'allow', 1);
await expectRes('chrome batch with click → approval when risky', () => call('mcp__claude-in-chrome__browser_batch', { actions: [{ name: 'computer', input: { action: 'left_click', action_summary: 'Send message' } }] }, chrome), 'allow', 1);
// [checkout] final pay/place-order clicks need request_purchase first (server/purchase.ts)
await expectRes('pay click without purchase → deny (request_purchase first)', () => call('mcp__claude-in-chrome__computer', { action: 'left_click', action_summary: 'Clicks Bekreft bestilling' }, chrome), 'deny', 0);

ctx = { ...ctx, ctl: null };
await expectRes('state-changing with no task → deny', () => call('mcp__claude-in-chrome__computer', { action: 'left_click' }, chrome), 'deny', 0);
ctx = { ...ctx, ctl: makeCtl() };

await expectRes('Write outside home denied', () => call('Write', { file_path: path.join(tmp, 'elsewhere.txt'), content: 'x' }), 'deny');
await expectRes('Write in project allowed', () => call('Write', { file_path: path.join(proj, 'src/a.ts'), content: 'x' }), 'allow');
await expectRes('Write .env.local denied', () => call('Write', { file_path: path.join(proj, '.env.local'), content: 'x' }), 'deny');
await expectRes('Write .git denied', () => call('Write', { file_path: path.join(proj, '.git/config'), content: 'x' }), 'deny');
// P2: creating symlinks needs admin (or Developer Mode) on Windows; skip this one case there instead of crashing.
let linked = true;
try { fs.symlinkSync('/etc', path.join(proj, 'etclink')); } catch (e) { linked = false; console.log(`SKIP Write via symlink out of project denied (${(e as NodeJS.ErrnoException).code})`); }
if (linked) await expectRes('Write via symlink out of project denied', () => call('Write', { file_path: path.join(proj, 'etclink/x'), content: 'x' }), 'deny');
await expectRes('Read .env denied', () => call('Read', { file_path: path.join(proj, '.env') }), 'deny');
await expectRes('Read .env.example allowed', () => call('Read', { file_path: path.join(proj, '.env.example') }), 'allow');
await expectRes('Read in home allowed', () => call('Read', { file_path: path.join(home, 'CLAUDE.md') }), 'allow');
await expectRes('Read /etc/passwd denied', () => call('Read', { file_path: '/etc/passwd' }), 'deny');

await expectRes('Bash ls allowed', () => call('Bash', { command: 'ls -la' }), 'allow', 0);
await expectRes('Bash ls 2>/dev/null allowed', () => call('Bash', { command: 'ls playbooks actions 2>/dev/null' }), 'allow', 0);
await expectRes('Bash cat 2>&1 allowed', () => call('Bash', { command: 'cat CLAUDE.md 2>&1 | head -5' }), 'allow', 0);
await expectRes('Bash git status && git diff allowed', () => call('Bash', { command: 'git status && git diff' }), 'allow', 0);
await expectRes('Bash stripe --version allowed', () => call('Bash', { command: 'stripe --version' }), 'allow', 0);
await expectRes('Bash cat .env.local denied', () => call('Bash', { command: 'cat .env.local' }), 'deny', 0);
await expectRes('Bash printenv denied', () => call('Bash', { command: 'printenv' }), 'deny', 0);
await expectRes('Bash npm i x → approval', () => call('Bash', { command: 'npm i x' }), 'allow', 1);
check('npm i risk high, draft = command', approvals.at(-1)!.risk === 'high' && approvals.at(-1)!.draft === 'npm i x');
await expectRes('Bash ls > file → approval', () => call('Bash', { command: 'ls > out.txt' }), 'allow', 1);
check('redirect risk med', approvals.at(-1)!.risk === 'med');
await expectRes('Bash find -delete → approval', () => call('Bash', { command: 'find . -name x -delete' }), 'allow', 1);
nextDecision = { decision: 'edited', finalText: 'npm i y' };
const ed = await expectRes('Bash edited → command replaced', () => call('Bash', { command: 'npm i x' }), 'allow', 1);
check('edited command', ed.behavior === 'allow' && ed.updatedInput?.command === 'npm i y');
nextDecision = { decision: 'approved' };

await expectRes('claude.ai connector denied', () => call('mcp__claude_ai_Claude_Docs__create', {}, { name: 'claude.ai Claude Docs', source: 'claudeai' }), 'deny', 0);
await expectRes('internal sdk tool allowed', () => call('mcp__autopilot__set_plan', { title: 'x' }, { name: 'autopilot', source: 'sdk' }), 'allow', 0);
await expectRes('config server named autopilot (not sdk) denied', () => call('mcp__autopilot__set_plan', {}, { name: 'autopilot', source: 'user' }), 'deny', 0);
await expectRes('WebFetch denied for non-provision', () => call('WebFetch', { url: 'https://x.com' }), 'deny');
ctx = { ...ctx, ctl: makeCtl({ provision: { service: 'stripe', needs: [], mode: 'test' } }) };
await expectRes('WebFetch allowed for provision', () => call('WebFetch', { url: 'https://x.com' }), 'allow');
await expectRes('Agent denied', () => call('Agent', {}), 'deny');
await expectRes('unknown tool → approval', () => call('SomethingNew', {}), 'allow', 1);

// ---------- redactor ----------
const r = createRedactor();
const k = ['sk', 'test', '51AbCdEfGhIjKlMnOpQrStUv'].join('_'); // built at runtime: a fake key, kept out of secret scanners
check('sk_test_ key masked by regex', r.redact(`key is ${k}.`) === 'key is sk_test_••••.', r.redact(`key is ${k}.`));
r.add('my-custom-secret-value-42');
check('known value masked', !r.redact('x my-custom-secret-value-42 y').includes('custom-secret'));
check('KEY= line masked', r.redact('RESEND_API_KEY=abcdefgh123') === 'RESEND_API_KEY=••••', r.redact('RESEND_API_KEY=abcdefgh123'));
check('Bearer masked', r.redact('Authorization: Bearer abc.def.ghi123') === 'Authorization: Bearer ••••');
const frame = 'A'.repeat(50_000) + k;
check('base64 frame untouched', r.redact(frame) === frame);
const deep = r.redactValue({ a: [{ b: k }], n: 1 });
check('redactValue deep-walks', JSON.stringify(deep) === JSON.stringify({ a: [{ b: 'sk_test_••••' }], n: 1 }));
const t0 = performance.now();
const big = 'lorem ipsum dolor '.repeat(10_000);
for (let i = 0; i < 20; i++) r.redact(big);
check('redact is fast on 180 KB text', performance.now() - t0 < 500, performance.now() - t0);

// ---------- secrets ----------
const sr = createRedactor();
const cap = await captureSecret({ name: 'STRIPE_SECRET_KEY', command: 'echo sk_test_abc123XYZ987654321', target: '.env.local', expectPrefix: 'sk_test_' }, { projectDir: proj, redactor: sr });
const env = fs.readFileSync(path.join(proj, '.env.local'), 'utf8');
check('captureSecret ok', cap.ok, cap);
check('value stored in .env.local', env.includes('STRIPE_SECRET_KEY=sk_test_abc123XYZ987654321'), env);
// P2: Windows has no POSIX file modes (stat reports 0666); the check only means something elsewhere.
if (process.platform === 'win32') console.log('SKIP .env.local mode 0600 (no POSIX modes on Windows)');
else check('.env.local mode 0600', (fs.statSync(path.join(proj, '.env.local')).mode & 0o777) === 0o600);
check('.gitignore has .env*', fs.readFileSync(path.join(proj, '.gitignore'), 'utf8').split('\n').includes('.env*'));
check('message has no full value', !cap.message.includes('abc123XYZ987654321') && cap.message === 'stored STRIPE_SECRET_KEY (sk_test_••••4321)', cap.message);
check('captured value registered with redactor', sr.redact('x sk_test_abc123XYZ987654321') === 'x sk_test_••••');
await captureSecret({ name: 'STRIPE_SECRET_KEY', command: 'echo sk_test_newvalue000011112222', target: '.env.local', expectPrefix: 'sk_test_' }, { projectDir: proj, redactor: sr });
const env2 = fs.readFileSync(path.join(proj, '.env.local'), 'utf8');
check('upsert replaces existing line', env2.match(/STRIPE_SECRET_KEY=/g)?.length === 1 && env2.includes('newvalue000011112222'));
const out = await captureSecret({ name: 'X', command: 'echo sk_test_abc123XYZ987654321', target: '../evil/.env', expectPrefix: 'sk_test_' }, { projectDir: proj, redactor: sr });
check('target outside projectDir rejected', !out.ok, out);
const notEnv = await storeSecret({ name: 'X', value: 'whatever12345', target: 'config.json' }, { projectDir: proj, redactor: sr });
check('non-.env target rejected', !notEnv.ok, notEnv);
const fail = await captureSecret({ name: 'X', command: 'echo sk_test_leakedvalue12345678; echo boom >&2; exit 3', target: '.env.local', expectPrefix: 'pk_test_' }, { projectDir: proj, redactor: sr });
check('failure reports exit code + stderr, not stdout', !fail.ok && fail.message.includes('3') && fail.message.includes('boom') && !fail.message.includes('leakedvalue'), fail);
const st = await storeSecret({ name: 'RESEND_API_KEY', value: 're_abcdefgh_12345678', target: '.env.local' }, { projectDir: proj, redactor: sr });
check('storeSecret ok + masked message', st.ok && st.message === 'stored RESEND_API_KEY (re_••••5678)' && fs.readFileSync(path.join(proj, '.env.local'), 'utf8').includes('RESEND_API_KEY=re_abcdefgh_12345678'), st);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
