// P2 C1: production plumbing: structured log (redaction, rotation, stdout clean), durable task table and crash
// recovery, home migrations, retention (only allowed places), manifest checks.
// Plain script: npx tsx server/ops.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-ops-'));
process.env.AUTOPILOT_HOME = HOME; // before any import that reads config
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';
const L = await import('./log.js');
const { createRedactor } = await import('./redact.js');
const { createTaskStore, restorePlan, RESUME_MAX_AGE_MS } = await import('./task-store.js');
const { createTaskManager } = await import('./tasks.js');
const { createBus } = await import('./bus.js');
const M = await import('./migrate.js');
const R = await import('./retention.js');
import type { Operator, Task, TaskControl } from './types.js';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 400) : ''}`);
  if (!cond) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- 1. log ----------
{
  // stdout untouched before init (entries go to stderr) — run in a child so we can see both streams
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', "const L = await import('./server/log.ts'); L.logger('t').info('hello', { a: 1 });"], { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', env: { ...process.env } });
  check('log: nothing on stdout before initLogFile', r.stdout === '', r.stdout);
  check('log: entry goes to stderr as JSON', /"component":"t".*"msg":"hello"/.test(r.stderr), r.stderr);

  const file = path.join(HOME, 'logs', 'server.log');
  L.initLogFile(file, { maxBytes: 64 * 1024, files: 3, mirror: false });
  const red = createRedactor();
  red.add('vault-secret-value-123');
  L.setLogRedactor(red);
  L.addLogSecret('0123456789abcdef'.repeat(4));
  const log = L.logger('tasks');
  log.info('opening', { url: `http://127.0.0.1:7777/?token=${'0123456789abcdef'.repeat(4)}`, typed: 'vault-secret-value-123', key: 'sk-ant-abcdefghijklmnopqrstuvwxyz0123', card: '4242 4242 4242 4242' });
  red.add(String.raw`pa"ss\word-with-quote`);
  log.info('typed', { value: String.raw`pa"ss\word-with-quote` });
  log.error('boom', { err: new Error('kaput') });
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const parsed = lines.map((l) => JSON.parse(l));
  check('log: JSON lines with ts, level, component, msg, pid', parsed.every((j) => j.ts && j.level && j.component === 'tasks' && j.msg && j.pid === process.pid), parsed);
  const text = lines.join('\n');
  check('log: token, vault value, API key and card number are redacted', !text.includes('0123456789abcdef0123') && !text.includes('vault-secret-value-123') && !text.includes('abcdefghijklmnopqrstuvwxyz0123') && !/4242 4242 4242 4242/.test(text), text);
  check('log: a secret with quotes/backslashes is still redacted', !text.includes('word-with-quote'), text);
  check('log: errors carry name/message/stack', parsed[2].err?.message === 'kaput' && typeof parsed[2].err?.stack === 'string');
  // a huge line is cut but stays valid JSON
  log.warn('big', { blob: 'x'.repeat(50_000) });
  const last = fs.readFileSync(file, 'utf8').trim().split('\n').pop()!;
  check('log: oversize entry cut, still JSON', (() => { try { const j = JSON.parse(last); return j.cut === true && last.length < 9000; } catch { return false; } })(), last.slice(0, 200));
  // rotation
  for (let i = 0; i < 600; i++) log.info('filler', { i, pad: 'y'.repeat(300) });
  const rotated = fs.readdirSync(path.join(HOME, 'logs')).filter((f) => f.startsWith('server.log'));
  check('log: rotates by size, keeps at most N files', rotated.includes('server.log.1') && rotated.length <= 4 && fs.statSync(file).size <= 64 * 1024 + 1000, rotated);
  const read = L.readLogLines(file, { tail: 5, level: 'warn' });
  check('log: readLogLines filters by level across rotated files', read.length >= 1 && read.every((j) => j.level === 'warn' || j.level === 'error'), read.map((j) => j.msg));
  const tail = L.readLogLines(file, { tail: 3 });
  check('log: tail returns the newest entries in order', tail.length === 3 && (tail[2].i as number) === 599, tail.map((j) => j.i));
}

// ---------- 2. task store + restore ----------
{
  const file = path.join(HOME, 'tasks-a.jsonl');
  const red = createRedactor();
  const st = createTaskStore(file, { redactor: red });
  const now = Date.now();
  const base = { source: 'claude_code' as const, kind: 'delegated' as const, domains: [] as string[] };
  const rows: Task[] = [
    { ...base, id: 't_done000001', goal: 'done one', state: 'done', createdAt: now - 5000, endedAt: now - 4000, summary: 'ok' },
    { ...base, id: 't_run0000001', goal: 'buy a thing', state: 'running', createdAt: now - 3000, startedAt: now - 2900 },
    { ...base, id: 't_dry0000001', goal: 'find offers', state: 'needs_user', createdAt: now - 2500, startedAt: now - 2400, dryRun: true },
    { ...base, id: 't_q00000001a', goal: 'queued young', state: 'queued', createdAt: now - 1000, dryRun: true },
    { ...base, id: 't_q00000003c', goal: 'queued young, may act', state: 'queued', createdAt: now - 900 },
    { ...base, id: 't_q00000002b', goal: 'queued old', state: 'queued', createdAt: now - RESUME_MAX_AGE_MS - 1000 },
    { ...base, id: 't_hands00001', goal: 'hands', state: 'queued', createdAt: now - 500, intent: 'hands', source: 'mcp' },
    { ...base, id: 't_prov000001', goal: 'Provision x', state: 'queued', createdAt: now - 400, provision: { service: 'x', needs: ['K'], mode: 'test' } },
  ];
  for (const r of rows) st.put(r);
  st.put({ ...rows[1], goal: 'buy with sk-ant-abcdefghijklmnopqrstuvwxyz0123 and 4242424242424242', question: { id: 'q', text: 'secret q', kind: 'question' } } as Task);
  fs.appendFileSync(file, '{"id":"t_torn'); // torn last line after a crash
  const raw = fs.readFileSync(file, 'utf8');
  check('store: persisted copy is redacted (keys, card numbers)', !raw.includes('abcdefghijklmnopqrstuvwxyz0123') && !raw.includes('4242424242424242'));
  check('store: questions are never persisted', !raw.includes('secret q'));
  const loaded = createTaskStore(file).load();
  check('store: load keeps last snapshot per id, ignores a torn line', loaded.length === rows.length && loaded.find((t) => t.id === 't_run0000001')!.goal.startsWith('buy with'), loaded.map((t) => t.id));
  const plan = restorePlan(loaded, now);
  const act = Object.fromEntries(plan.map((d) => [d.task.id, d.action]));
  check('restore: terminal kept, running/needs_user interrupted', act.t_done000001 === 'keep' && act.t_run0000001 === 'interrupt' && act.t_dry0000001 === 'interrupt', act);
  check('restore: young queued dry run resumes; non-dry, old, hands and provision queued are interrupted', act.t_q00000001a === 'resume' && act.t_q00000003c === 'interrupt' && act.t_q00000002b === 'interrupt' && act.t_hands00001 === 'interrupt' && act.t_prov000001 === 'interrupt', act);
  const runNote = plan.find((d) => d.task.id === 't_run0000001')!.summary!;
  const dryNote = plan.find((d) => d.task.id === 't_dry0000001')!.summary!;
  check('restore: running non-dry task warns about side effects; dry run says safe', /Check the site/.test(runNote) && /safe to run it again/.test(dryNote), { runNote, dryNote });
  const purch = restorePlan([{ ...rows[1], purchaseRequested: true }], now)[0].summary!;
  check('restore: a task that requested a purchase says a payment may have been submitted', /payment may have been submitted/.test(purch) && /Do not retry automatically/.test(purch));
  {
    const f2 = path.join(HOME, 'tasks-alt.jsonl');
    const st2 = createTaskStore(f2, { redactor: red });
    st2.put({ ...base, id: 't_alt0000001', goal: 'look up sk-ant-abcdefghijklmnopqrstuvwxyz0123', state: 'queued', createdAt: now, dryRun: true });
    const d2 = restorePlan(createTaskStore(f2).load(), now)[0];
    check('restore: a task whose stored copy was masked is never re-run from it', d2.task.altered === true && d2.action === 'interrupt', d2);
  }
  check('restore: after `autopilot stop` nothing resumes', restorePlan(loaded, now, { stoppedOnPurpose: true }).every((d) => d.action !== 'resume'));
  st.compact();
  const after = fs.readFileSync(file, 'utf8').trim().split('\n');
  check('store: compaction rewrites one line per task, no tmp left', after.length === rows.length && !fs.readdirSync(HOME).some((f) => f.endsWith('.tmp')), after.length);

  // TaskManager end to end: restore into a fresh manager, `wait` on old ids, queued task runs
  const ran: string[] = [];
  const op: Operator = {
    async runTask(ctl: TaskControl) { ran.push(ctl.task.id); ctl.finish('ran'); },
    sendUserText() {}, async interrupt() {}, setCareful() {}, async close() {},
  };
  const bus = createBus(red);
  const tm = createTaskManager({ bus, operator: op, store: createTaskStore(file, { redactor: red }) });
  const n = tm.restore();
  check('tm.restore counts', n.kept === 1 && n.interrupted === 6 && n.resumed === 1, n);
  await sleep(50);
  const v = await tm.wait('t_run0000001', 1);
  check('wait on an interrupted id answers failed + interrupted + mayHaveSideEffects', v?.state === 'failed' && v.interrupted === true && v.mayHaveSideEffects === true && /Interrupted/.test(v.summary ?? ''), v);
  const d = await tm.wait('t_done000001', 1);
  check('wait on a finished id from before the restart answers', d?.state === 'done' && d.summary === 'ok', d);
  check('resumed queued task ran', ran.includes('t_q00000001a') && tm.view('t_q00000001a')?.state === 'done', ran);
  check('hands task was not run', !ran.includes('t_hands00001'));
  // stopAll: running task cancelled with a note; queued cancelled
  let release: () => void = () => {};
  const op2: Operator = { ...op, async runTask() { await new Promise<void>((r) => { release = r; }); } };
  const tm2 = createTaskManager({ bus, operator: op2, store: createTaskStore(path.join(HOME, 'tasks-b.jsonl')) });
  const a = tm2.create({ goal: 'long', source: 'user', kind: 'delegated' });
  const b = tm2.create({ goal: 'next', source: 'user', kind: 'delegated' });
  await sleep(20);
  await tm2.stopAll('Autopilot was stopped (test)');
  release();
  check('stopAll: running task cancelled with a side-effects note', tm2.view(a.id)?.state === 'cancelled' && /stopped \(test\) while this task was running/.test(tm2.view(a.id)?.summary ?? '') && tm2.view(a.id)?.interrupted === true, tm2.view(a.id));
  check('stopAll: queued task cancelled, not left to resume', tm2.view(b.id)?.state === 'cancelled');
  const persisted = createTaskStore(path.join(HOME, 'tasks-b.jsonl')).load();
  check('stopAll: cancellations are persisted', persisted.every((t) => t.state === 'cancelled'), persisted.map((t) => t.state));
}

// ---------- 2b. process identity ----------
{
  const P = await import('./proc.js');
  const home = path.join(os.tmpdir(), 'John Doe', '.autopilot');
  // Windows quotes an argument with a space; the id argument never has one.
  const cmd = `"${process.execPath}" --import file:///x/tsx/dist/loader.mjs "${path.join('repo', 'server', 'index.ts')}" ${P.homeIdArg(home)}`;
  check('proc: a daemon of a home with a space in its path is recognised', P.isDaemonOf(cmd, home) && P.isDaemonOf(cmd, home + path.sep));
  check('proc: another home\'s daemon and non-daemons are not', !P.isDaemonOf(cmd, path.join(os.tmpdir(), 'Jane', '.autopilot')) && !P.isDaemonOf('chrome.exe ' + P.homeIdArg(home), home) && !P.isDaemonOf(null, home));
}

// ---------- 3. migrations ----------
{
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-mig-fresh-'));
  const r1 = M.migrateHome(fresh);
  check('migrate: fresh home is stamped current, nothing runs', r1.ok && r1.fresh === true && M.readVersion(fresh)?.homeVersion === M.CURRENT_HOME_VERSION, r1);
  const v1 = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-mig-v1-'));
  fs.writeFileSync(path.join(v1, 'config.json'), '{}');
  const seen: string[] = [];
  const steps = [{ from: 1, to: 2, what: 'a', run: () => { seen.push('1-2'); } }, { from: 2, to: 3, what: 'b', run: () => { seen.push('2-3'); } }];
  const r2 = M.migrateHome(v1, { migrations: steps, current: 3 });
  check('migrate: unstamped home with state is v1 and runs every step in order', r2.ok && seen.join() === '1-2,2-3' && M.readVersion(v1)?.homeVersion === 3, { r2, seen });
  const r3 = M.migrateHome(v1, { migrations: steps, current: 3 });
  check('migrate: second run is a no-op', r3.ok && r3.ran.length === 0 && seen.length === 2);
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-mig-bad-'));
  fs.writeFileSync(path.join(bad, 'config.json'), '{}');
  const r4 = M.migrateHome(bad, { migrations: [steps[0], { from: 2, to: 3, what: 'b', run: () => { throw new Error('nope'); } }], current: 3 });
  check('migrate: a failing step stops at the last good version with a fix line', !r4.ok && M.readVersion(bad)?.homeVersion === 2 && !!(r4 as { fix?: string }).fix, r4);
  fs.writeFileSync(M.versionFile(bad), JSON.stringify({ homeVersion: 9, minReader: 9 }));
  const r5 = M.migrateHome(bad);
  check('migrate: a home from a newer, incompatible Autopilot is refused', !r5.ok && /newer Autopilot/.test((r5 as { error: string }).error));
  fs.writeFileSync(M.versionFile(bad), JSON.stringify({ homeVersion: 9, minReader: 1 }));
  check('migrate: a newer home that older code may read is accepted', M.migrateHome(bad).ok);
}

// ---------- 4. retention ----------
{
  const home = HOME;
  const runs = path.join(home, 'runs');
  const old = Date.now() - 60 * 86_400_000;
  const mk = (p: string, body = 'x'.repeat(100), mtime = old) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); fs.utimesSync(p, mtime / 1000, mtime / 1000); };
  mk(path.join(runs, '2026-01-01-t_old0000001.jsonl'));
  mk(path.join(runs, '2026-01-01-t_old0000001.report.md'));
  mk(path.join(runs, 't_old0000001', 'evidence.jsonl'));
  mk(path.join(runs, 't_new0000001', 'evidence.jsonl'), 'x', Date.now());
  mk(path.join(runs, 't_mix0000001', 'old.jsonl'));
  mk(path.join(runs, 't_mix0000001', 'fresh.jsonl'), 'x', Date.now()); // dir age = newest file inside
  mk(path.join(runs, '2026-01-01-t_live000001.jsonl')); // a task still running per tasks.jsonl
  mk(path.join(runs, 'outcomes.jsonl'));
  mk(path.join(runs, 'golden', 'g.jsonl'));
  mk(path.join(runs, 'evals', 'e1.json'));
  mk(path.join(home, '.playwright-mcp', 'page-1.yml'), 'x', Date.now() - 5 * 86_400_000);
  mk(path.join(home, 'flows', 'f.json'));
  mk(path.join(home, '.env.vault'));
  mk(path.join(home, 'wallet.enc'));
  mk(path.join(home, 'receipts', 'r.eml'));
  mk(path.join(home, 'logs', 'daemon.out.1'));
  fs.writeFileSync(path.join(home, 'tasks.jsonl'), JSON.stringify({ id: 't_live000001', state: 'running', createdAt: 1 }) + '\n');
  // a link out of the home inside runs/: never followed
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-outside-'));
  mk(path.join(outside, 'precious.txt'));
  let linked = false;
  try { fs.symlinkSync(outside, path.join(runs, 't_link000001'), 'junction'); linked = true; } catch { /* no permission */ }

  const dry = R.cleanup({ dryRun: true });
  check('cleanup --dry-run deletes nothing', fs.existsSync(path.join(runs, '2026-01-01-t_old0000001.jsonl')) && dry.deleted.length > 0, dry.deleted);
  const res = R.cleanup();
  const exists = (p: string) => fs.existsSync(path.join(home, p));
  check('cleanup: old run file, report, evidence dir, eval run, playwright file, rotated daemon.out deleted',
    !exists('runs/2026-01-01-t_old0000001.jsonl') && !exists('runs/2026-01-01-t_old0000001.report.md') && !exists('runs/t_old0000001') && !exists('runs/evals/e1.json') && !exists('.playwright-mcp/page-1.yml') && !exists('logs/daemon.out.1'), res.deleted);
  check('cleanup: recent dir and a dir with a fresh file kept', exists('runs/t_new0000001/evidence.jsonl') && exists('runs/t_mix0000001/fresh.jsonl'));
  check('cleanup: a running task\'s run file kept', exists('runs/2026-01-01-t_live000001.jsonl'));
  check('cleanup: never outcomes, golden, flows, vault, wallet, receipts, tasks.jsonl',
    ['runs/outcomes.jsonl', 'runs/golden/g.jsonl', 'flows/f.json', '.env.vault', 'wallet.enc', 'receipts/r.eml', 'tasks.jsonl'].every(exists));
  check('cleanup: links are never followed', fs.existsSync(path.join(outside, 'precious.txt')), { linked });
  // size cap only counts deletable entries
  for (let i = 0; i < 3; i++) mk(path.join(runs, `2026-11-0${i + 1}-t_cap000000${i}.jsonl`), 'z'.repeat(400_000), Date.now() - (5 - i) * 86_400_000);
  mk(path.join(runs, 'golden', 'big.jsonl'), 'g'.repeat(2_000_000));
  const capped = R.cleanup({ settings: { maxRunsMB: 0.9 } });
  check('cleanup: size cap removes oldest run files first, ignoring golden', !exists('runs/2026-11-01-t_cap0000000.jsonl') && exists('runs/2026-11-03-t_cap0000002.jsonl') && exists('runs/golden/big.jsonl'), capped.deleted);
  mk(path.join(runs, 'audit_reports1', 'keep.txt'));
  mk(path.join(runs, 'notes.md'));
  R.cleanup();
  check('cleanup: names that only look like run data are kept', exists('runs/audit_reports1/keep.txt') && exists('runs/notes.md'));
  mk(path.join(runs, '2026-01-02-t_zer0000000.jsonl'), 'q'.repeat(10), Date.now() - 2 * 86_400_000);
  R.cleanup({ settings: { maxRunsMB: 0 } });
  check('cleanup: maxRunsMB 0 means no size cap', exists('runs/2026-01-02-t_zer0000000.jsonl'));
  check('parseAge', R.parseAge('30d') === 30 * 86_400_000 && R.parseAge('12h') === 12 * 3600_000 && R.parseAge('2w') === 14 * 86_400_000 && R.parseAge('x') === null);
}

// ---------- 5. plugin / marketplace manifests ----------
{
  const root = path.resolve(import.meta.dirname, '..');
  const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'check-manifests.mjs')], { cwd: root, encoding: 'utf8' });
  check('manifests: the repo\'s plugin and marketplace manifests pass', r.status === 0, r.stdout + r.stderr);
  const broken = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-manifest-'));
  fs.cpSync(path.join(root, '.claude-plugin'), path.join(broken, '.claude-plugin'), { recursive: true });
  fs.cpSync(path.join(root, 'plugin'), path.join(broken, 'plugin'), { recursive: true });
  const pj = JSON.parse(fs.readFileSync(path.join(broken, '.claude-plugin', 'plugin.json'), 'utf8'));
  pj.name = 'Not Kebab'; pj.hooks = './plugin/hooks/missing.json';
  fs.writeFileSync(path.join(broken, '.claude-plugin', 'plugin.json'), JSON.stringify(pj));
  const r2 = spawnSync(process.execPath, [path.join(root, 'scripts', 'check-manifests.mjs'), broken], { encoding: 'utf8' });
  check('manifests: a broken copy fails with reasons', r2.status !== 0 && /kebab/i.test(r2.stdout + r2.stderr) && /missing\.json/.test(r2.stdout + r2.stderr), r2.stdout + r2.stderr);
}

console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
