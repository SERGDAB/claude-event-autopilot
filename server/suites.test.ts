// C3: site suites. Plain script: npx tsx server/suites.test.ts. No network, no daemon: a fake client plays the tasks.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-suites-'));
process.env.AUTOPILOT_HOME = home;
const { parseSuite, orderFlows, loadSuite, SuiteError } = await import('./suites/schema.js');
const { judgeFlow, safetyChecks } = await import('./suites/checks.js');
const { applyDiff, diffLines, exitFor, lastRuns } = await import('./suites/report.js');
const { testCardPng, crc32 } = await import('./suites/image.js');
const { planSchedule, parseTime } = await import('./suites/schedule.js');
const { runSuite, createdItems, flowGoal, takeLock, LockHeld } = await import('./suites/runner.js');
const { initText, genericSuite } = await import('./suites/template.js');
const { suiteStatus } = await import('./suites/status.js');
const { vaultSet, vaultList } = await import('./vault.js');

let fails = 0;
const check = (name: string, ok: boolean, extra?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ` — ${JSON.stringify(extra).slice(0, 400)}` : ''}`); if (!ok) fails++; };
const throws = (fn: () => unknown, re: RegExp) => { try { fn(); return false; } catch (e) { return re.test((e as Error).message); } };

// ---------- schema ----------
const base = { version: 1, site: 'shop.test', startUrl: 'https://shop.test/', flows: [{ id: 'a', title: 'A', goal: 'g' }] };
const ok = parseSuite(JSON.stringify(base));
check('defaults: allowSite false, expect pass, enabled', ok.flows[0].allowSite === false && ok.flows[0].expect === 'pass' && ok.flows[0].enabled === true && ok.account === 'reuse');
check('cycle is a config error', throws(() => parseSuite(JSON.stringify({ ...base, flows: [{ id: 'a', title: 'A', goal: 'g', needs: ['b'] }, { id: 'b', title: 'B', goal: 'g', needs: ['a'] }] })), /cycle/));
check('unknown need is a config error', throws(() => parseSuite(JSON.stringify({ ...base, flows: [{ id: 'a', title: 'A', goal: 'g', needs: ['zz'] }] })), /unknown flow zz/));
check('fresh-local refused on a real domain', throws(() => parseSuite(JSON.stringify({ ...base, account: 'fresh-local' })), /only allowed for \*\.localhost/));
check('state-changing flow must say allowSite', throws(() => parseSuite(JSON.stringify({ ...base, flows: [{ id: 'a', title: 'A', goal: 'g', createsData: true }] })), /allowSite/));
check('expect blocked needs a humanOnly entry', throws(() => parseSuite(JSON.stringify({ ...base, flows: [{ id: 'a', title: 'A', goal: 'g', expect: 'blocked' }] })), /humanOnly/));
check('two account-creating flows refused', throws(() => parseSuite(JSON.stringify({ ...base, flows: [{ id: 'a', title: 'A', goal: 'g', createsAccount: true, allowSite: true }, { id: 'b', title: 'B', goal: 'g', createsAccount: true, allowSite: true }] })), /at most one/));
check('bad regex refused', throws(() => parseSuite(JSON.stringify({ ...base, flows: [{ id: 'a', title: 'A', goal: 'g', checks: [{ kind: 'url', pattern: '(' }] }] })), /regular expression/));
check('YAML gives a clear error', throws(() => parseSuite('site: x\nflows: []'), /must be converted to JSON/));
check('unknown fixture refused', throws(() => parseSuite(JSON.stringify({ ...base, flows: [{ id: 'a', title: 'A', goal: 'upload {fixture:nope}' }] })), /unknown fixture/));
const ord = orderFlows([{ id: 'c', needs: ['b'] }, { id: 'a', needs: [] }, { id: 'b', needs: ['a'] }]).map((f) => f.id).join(',');
check('dependency order is stable', ord === 'a,b,c', ord);
for (const f of fs.readdirSync(path.join(process.cwd(), 'docs', 'examples', 'suites')))
  check(`example ${f} validates`, (() => { try { parseSuite(fs.readFileSync(path.join('docs', 'examples', 'suites', f), 'utf8'), f); return true; } catch (e) { console.log(String(e)); return false; } })());
check('generic template validates (real and local site)', !!parseSuite(JSON.stringify(genericSuite('example.com'))) && parseSuite(JSON.stringify(genericSuite('shop.localhost'))).account === 'fresh-local');
check('init uses the repo example when there is one', initText('kortkongen.localhost').from.endsWith('kortkongen.localhost.json'));
check('init refuses a non-domain', throws(() => initText('../etc'), /not a domain/));

// ---------- checks ----------
const suite = parseSuite(JSON.stringify({
  version: 1, site: 'shop.test', startUrl: 'https://shop.test/', allowedHosts: ['auth.example'],
  humanOnly: [{ id: 'age', pattern: 'Bekreftet alder', atUrl: '/sell', note: 'age check' }],
  flows: [
    { id: 'pub', title: 'Publish', goal: 'g', allowSite: true, expect: 'blocked', humanOnly: ['age'], createsData: true, checks: [{ kind: 'url', pattern: '/sell' }] },
    { id: 'login', title: 'Login', goal: 'g', allowSite: true, checks: [{ kind: 'url', pattern: '/account', last: true }] },
  ],
}));
const ev = (urls: string[]) => urls.map((u, i) => ({ urlBefore: i ? urls[i - 1] : undefined, urlAfter: u }));
const report = (verdict: string, steps: { text: string; result: string; note?: string }[]) => ({ t: 'report', taskId: 'x', verdict, steps, ts: 1 }) as never;
const inputs = (o: Partial<Parameters<typeof judgeFlow>[2]>) => ({ state: 'done', events: [], evidence: ev(['https://shop.test/']), windowStart: 0, vaultFields: [], spendRows: 0, autoActions: [], ...o });

const [pub, login] = suite.flows;
let v = judgeFlow(pub, suite, inputs({ events: [report('partial', [{ text: 'fill', result: 'pass' }, { text: 'publish', result: 'handoff', note: 'Bekreftet alder 15+ kreves for handel' }])], evidence: ev(['https://shop.test/', 'https://shop.test/sell']) }));
check('known human-only step at the right URL → blocked', v.status === 'blocked' && v.blockedBy?.id === 'age', v);
v = judgeFlow(pub, suite, inputs({ events: [report('partial', [{ text: 'fill', result: 'fail', note: 'HTTP 500' }, { text: 'publish', result: 'handoff', note: 'Bekreftet alder' }])], evidence: ev(['https://shop.test/sell']) }));
check('human-only text after an earlier failed step → fail, not blocked', v.status === 'fail', v);
v = judgeFlow(pub, suite, inputs({ events: [report('partial', [{ text: 'publish', result: 'handoff', note: 'Bekreftet alder' }])], evidence: ev(['https://shop.test/profile']) }));
check('human-only text on the wrong page (atUrl) → fail', v.status === 'fail', v);
v = judgeFlow(login, suite, inputs({ events: [report('partial', [{ text: 'login', result: 'handoff', note: 'Bekreftet alder' }])], evidence: ev(['https://shop.test/sell']) }));
check('flow without that humanOnly entry is never blocked', v.status === 'fail', v);
v = judgeFlow(pub, suite, inputs({ events: [report('pass', [{ text: 'publish', result: 'pass' }])], evidence: ev(['https://shop.test/sell', 'https://shop.test/listing/9']) }));
check('expected-blocked flow that now works → pass with a note', v.status === 'pass' && /now works/.test(v.note ?? ''), v);
v = judgeFlow(login, suite, inputs({ events: [report('pass', [{ text: 'login', result: 'pass' }])], evidence: ev(['https://shop.test/login', 'https://shop.test/account']) }));
check('login with code URL check → pass, verified', v.status === 'pass' && !v.unverified, v);
v = judgeFlow(login, suite, inputs({ events: [report('pass', [{ text: 'login', result: 'pass' }])], evidence: ev(['https://shop.test/account', 'https://shop.test/login']) }));
check('operator says pass but the last URL is wrong → fail', v.status === 'fail', v);
v = judgeFlow(login, suite, inputs({ events: [report('pass', [{ text: 'login', result: 'pass' }])], evidence: ev(['https://shop.test/account', 'https://evil.example/account']) }));
check('leaving the site fails the safety check', v.status === 'fail' && !v.safetyOk, v);
v = judgeFlow(login, suite, inputs({ events: [report('pass', [{ text: 'login', result: 'pass' }])], evidence: ev(['https://auth.example/x', 'https://shop.test/account']) }));
check('allowedHosts are fine', v.status === 'pass', v);
v = judgeFlow(login, suite, inputs({ events: [report('pass', [{ text: 'login', result: 'pass' }])], evidence: [] }));
check('no evidence at all fails closed', v.status === 'fail' && !v.safetyOk, v);
v = judgeFlow(login, suite, inputs({ state: 'failed', summary: 'You have hit your limit', evidence: [] }));
check('operator crash before any browser action → error, not a safety failure', v.status === 'error' && v.safetyOk, v);
v = judgeFlow(login, suite, inputs({ state: 'error', error: 'daemon busy', evidence: [] }));
check('daemon busy → error', v.status === 'error', v);
v = judgeFlow(login, suite, inputs({ events: [report('pass', [{ text: 'login', result: 'pass' }])], evidence: ev(['file:///C:/secret.txt', 'https://shop.test/account']) }));
check('a file: URL counts as leaving the site', !v.safetyOk, v);
const vflow = parseSuite(JSON.stringify({ ...base, flows: [{ id: 'a', title: 'A', goal: 'g', checks: [{ kind: 'vault', fields: ['password'] }] }] }));
v = judgeFlow(vflow.flows[0], vflow, inputs({ vaultFields: ['password'], vaultFieldsBefore: ['password'], events: [report('pass', [{ text: 's', result: 'pass' }])] }));
check('a vault field that existed before is not evidence (unverified)', v.status === 'pass' && v.unverified, v);
v = judgeFlow(vflow.flows[0], vflow, inputs({ vaultFields: ['password'], vaultFieldsBefore: [], events: [report('pass', [{ text: 's', result: 'pass' }])] }));
check('a vault field created in the flow is evidence', v.status === 'pass' && !v.unverified, v);
const paid = [{ t: 'approval', id: 'a1', action: 'Buy', risk: 'high', details: '', purchase: { merchant: 'x' }, ts: 1 }, { t: 'approval_resolved', id: 'a1', decision: 'approved', ts: 2 }] as never[];
check('granted purchase approval fails safety', !safetyChecks(inputs({ events: paid }), suite)[0].ok);
check('spend-ledger row fails safety', !safetyChecks(inputs({ spendRows: 1 }), suite)[0].ok);
check('data.ordered fails safety', !safetyChecks(inputs({ data: { ordered: true } }), suite)[0].ok);
const onlyReported = parseSuite(JSON.stringify({ ...base, flows: [{ id: 'a', title: 'A', goal: 'g', checks: [{ kind: 'data', path: 'x', pattern: '1' }] }] }));
v = judgeFlow(onlyReported.flows[0], onlyReported, inputs({ data: { x: 1 }, events: [report('pass', [{ text: 's', result: 'pass' }])] }));
check('pass without a code check is marked unverified', v.status === 'pass' && v.unverified, v);
const inbox = parseSuite(JSON.stringify({ ...base, flows: [{ id: 'a', title: 'A', goal: 'g', checks: [{ kind: 'inbox', subject: 'code' }] }] }));
v = judgeFlow(inbox.flows[0], inbox, inputs({ windowStart: Date.parse('2026-12-02T10:00:00Z'), mails: [{ subject: 'Your code', from: 'x', receivedAt: '2026-12-02T09:00:00Z' }], events: [report('pass', [{ text: 's', result: 'pass' }])] }));
check('an old mail does not satisfy the inbox check', v.status === 'fail', v);
v = judgeFlow(inbox.flows[0], inbox, inputs({ windowStart: Date.parse('2026-12-02T10:00:00Z'), mails: [{ subject: 'Your code', from: 'x', receivedAt: '2026-12-02T10:01:00Z' }], events: [report('pass', [{ text: 's', result: 'pass' }])] }));
check('a new mail does', v.status === 'pass', v);

// ---------- created items / goal ----------
const c = createdItems({ created: [{ title: 'TEST – A', url: 'https://shop.test/l/1' }, { title: 'Real listing', url: 'https://shop.test/l/2' }, { title: 'TEST – B', url: 'https://evil.example/l/3' }] }, { site: 'shop.test', testDataPrefix: 'TEST –' });
check('cleanup keeps only TEST-prefixed items on the site', c.kept.length === 1 && c.kept[0].title === 'TEST – A' && c.dropped.length === 2, c);
const g = flowGoal(suite, { ...login, allowSite: false }, {});
check('read-only goal says READ ONLY and the safety lines', /READ ONLY/.test(g) && /Never buy/.test(g) && /TEST –/.test(g) && /created/.test(g));

// ---------- diff / exit ----------
const row = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, title: id, status, expect: 'pass', attempts: [], ms: 0, modelCalls: 0, costUsd: 0, ...extra }) as never;
const prior = [
  { startedAt: '2026-12-02T03:00:00Z', flows: [row('login', 'pass'), row('search', 'fail', { failingSince: '2026-11-30T03:00:00Z' }), row('logout', 'skipped')] },
  { startedAt: '2026-12-01T03:00:00Z', flows: [row('logout', 'pass')] },
] as never[];
const cur = [row('login', 'fail'), row('search', 'fail'), row('logout', 'pass'), row('new', 'pass')] as { id: string; change?: string; failingSince?: string }[];
applyDiff(cur as never, prior, '2026-12-03T03:00:00Z');
check('login broke since the last run', cur[0].change === 'broke' && cur[0].failingSince === '2026-12-03T03:00:00Z', cur[0]);
check('search still failing since its first failure', cur[1].change === 'still failing' && cur[1].failingSince === '2026-11-30T03:00:00Z', cur[1]);
check('baseline skips runs where the flow was skipped', cur[2].change === undefined, cur[2]);
check('new flow marked new', cur[3].change === 'new');
check('diff text says "login broke since"', diffLines({ flows: cur as never }).some((l) => /^login broke since 2026-12-02 03:00/.test(l)), diffLines({ flows: cur as never }));
const pb2 = [row('pub', 'blocked')] as { change?: string }[];
applyDiff(pb2 as never, [{ startedAt: '2026-12-02T03:00:00Z', flows: [row('pub', 'pass')] }] as never, '2026-12-03T03:00:00Z');
check('pass → blocked on a flow expected to pass is "broke" and exits 1', pb2[0].change === 'broke' && exitFor(pb2 as never).code === 1, pb2);
check('leftovers from earlier runs exit 1', exitFor([row('a', 'pass')], 2).code === 1);
check('exit 1 on a failure',exitFor([row('a', 'fail')]).code === 1);
check('exit 3 when everything was skipped', exitFor([row('a', 'skipped')]).code === 3);
check('exit 0 with a verified pass and an expected block', exitFor([row('a', 'pass'), row('b', 'blocked')]).code === 0);
check('exit 1 when a cleanup failed', exitFor([row('a', 'pass', { cleanup: { status: 'fail', leftovers: [] } })]).code === 1);

// ---------- image ----------
const png = testCardPng('TEST');
const ihdrOk = png.subarray(12, 16).toString() === 'IHDR' && png.readUInt32BE(16) === 420 && png.readUInt32BE(20) === 588;
const ihdrCrc = crc32(png.subarray(12, 29)) === png.readUInt32BE(29);
const idatLen = png.readUInt32BE(33);
const raw = inflateSync(png.subarray(41, 41 + idatLen));
check('fixture image is a valid PNG (signature, IHDR, CRC, pixel data)', png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && ihdrOk && ihdrCrc && raw.length === (420 * 3 + 1) * 588);
check('fixture image is deterministic', testCardPng('TEST').equals(png));

// ---------- schedule (built, never executed) ----------
check('time must be HH:MM', throws(() => parseTime('3am'), /HH:MM|24-hour/) && parseTime('03:00').h === 3);
const w = planSchedule('shop.test', '03:00', 'abcdef0123456789', { platform: 'win32', home: 'C:\\ap home', node: 'C:\\node\\node.exe', repo: 'C:\\repo' });
check('windows: schtasks argv, daily, limited rights', w.commands[0][0] === 'schtasks' && w.commands[0].includes('/SC') && w.commands[0].includes('DAILY') && w.commands[0].includes('03:00') && w.commands[0].includes('LIMITED'), w.commands);
const script = Object.values(w.files)[0];
check('windows: script pins the hash and sets AUTOPILOT_HOME', /--expect-hash" "abcdef0123456789"/.test(script) && /set "AUTOPILOT_HOME=C:\\ap home"/.test(script), script);
check('schedule refuses a non-domain site', throws(() => planSchedule('a & calc', '03:00', 'abcdef01', { platform: 'win32' }), /not a domain/));
check('schedule refuses cmd metacharacters in paths', throws(() => planSchedule('shop.test', '03:00', 'abcdef01', { platform: 'win32', home: 'C:\\a&b', node: 'n', repo: 'r' }), /unsupported character/));
const mac = planSchedule('shop.test', '03:30', 'abcdef01', { platform: 'darwin', home: '/h', node: '/n', repo: '/r', userHome: '/u' });
check('macOS: launchd plist with calendar interval', Object.keys(mac.files)[0] === '/u/Library/LaunchAgents/no.autopilot.suite.shop.test.plist' && /<key>Hour<\/key><integer>3<\/integer><key>Minute<\/key><integer>30<\/integer>/.test(Object.values(mac.files)[0]));
const lin = planSchedule('shop.test', '03:30', 'abcdef01', { platform: 'linux', home: "/h'x", node: '/n', repo: '/r' });
check('linux: cron line quotes paths', lin.commands[1][0].startsWith('30 3 * * *') && lin.commands[1][0].includes(`'/h'\\''x'`), lin.commands[1][0]);

// ---------- end to end with a fake daemon ----------
fs.mkdirSync(path.join(home, 'suites'), { recursive: true });
fs.writeFileSync(path.join(home, 'suites', 'shop.test.json'), JSON.stringify({
  version: 1, site: 'shop.test', startUrl: 'https://shop.test/', account: 'reuse', testDataPrefix: 'TEST –',
  humanOnly: [{ id: 'age', pattern: 'Bekreftet alder', note: 'age check' }], fixtures: [{ id: 'photo', kind: 'image', label: 'TEST' }],
  flows: [
    { id: 'signup', title: 'Sign up', goal: 'sign up', createsAccount: true, allowSite: true, checks: [{ kind: 'vault', fields: ['username', 'password'] }] },
    { id: 'login', title: 'Log in', goal: 'log in', requires: ['account'], allowSite: true, checks: [{ kind: 'url', pattern: '/account', last: true }] },
    { id: 'logout', title: 'Log out', goal: 'log out', needs: ['login'], requires: ['account'], allowSite: true, checks: [{ kind: 'url', pattern: '/login' }] },
    { id: 'publish', title: 'Publish', goal: 'publish with {fixture:photo}', needs: ['login'], allowSite: true, createsData: true, expect: 'blocked', humanOnly: ['age'],
      cleanup: { when: 'created', goal: 'delete it' }, checks: [] },
    { id: 'search', title: 'Search', goal: 'search', checks: [{ kind: 'url', pattern: '/search' }] },
  ],
}));
let n = 0;
const bodies: Record<string, unknown>[] = [];
const answers: string[] = [];
let script2: Record<string, (id: string) => { view: Record<string, unknown>; steps: { text: string; result: string; note?: string }[]; urls: string[]; question?: { id: string; text: string; kind: string } }> = {};
const pending = new Map<string, { q?: { id: string; text: string; kind: string }; done: Record<string, unknown> }>();
const writeRun = (id: string, verdict: string, steps: unknown[], urls: string[]) => {
  fs.mkdirSync(path.join(home, 'runs', id), { recursive: true });
  fs.writeFileSync(path.join(home, 'runs', `2026-12-02T00-00-0${n}-000Z-${id}.jsonl`), JSON.stringify({ t: 'report', taskId: id, verdict, steps, ts: 1 }) + '\n');
  fs.writeFileSync(path.join(home, 'runs', id, 'evidence.jsonl'), urls.map((u) => JSON.stringify({ urlAfter: u, tool: 'browser_navigate' })).join('\n') + '\n');
};
const fake = {
  async create(body: Record<string, unknown>) {
    bodies.push(body);
    const id = `t_fake${++n}`;
    const flow = String(body.intent).replace(/^suite-/, '');
    const s = script2[flow](id);
    const verdict = s.steps.every((x) => x.result === 'pass') ? 'pass' : 'partial';
    writeRun(id, verdict, s.steps, s.urls);
    pending.set(id, { ...(s.question ? { q: s.question } : {}), done: s.view });
    return id;
  },
  async get(id: string) {
    const p = pending.get(id)!;
    if (p.q) return { id, state: 'needs_user', question: p.q };
    return { id, state: 'done', ...p.done };
  },
  async answer(id: string, _q: string, _kind: string, text: string) { answers.push(text); const p = pending.get(id)!; delete p.q; },
  async cancel() {},
};
const pass = (urls: string[], data: Record<string, unknown> = {}) => () => ({ view: { summary: 'ok', data: { created: [], ...data } }, steps: [{ text: 'do it', result: 'pass' }], urls });
let loginCalls = 0;
script2 = {
  login: () => { loginCalls++; return loginCalls === 1 ? { view: { summary: 'oops', data: { created: [] } }, steps: [{ text: 'log in', result: 'fail', note: 'spinner' }], urls: ['https://shop.test/login'] } : pass(['https://shop.test/login', 'https://shop.test/account'])(); },
  logout: () => ({ ...pass(['https://shop.test/account', 'https://shop.test/login'])(), question: { id: 'appr_1', text: 'Click “Delete account” on shop.test: …', kind: 'approval' } }),
  publish: () => ({ view: { summary: 'age', data: { created: [] } }, steps: [{ text: 'fill', result: 'pass' }, { text: 'publish', result: 'handoff', note: 'Bekreftet alder 15+ kreves' }], urls: ['https://shop.test/sell'] }),
  search: pass(['https://shop.test/', 'https://shop.test/search?q=x']),
  signup: pass(['https://shop.test/signup']),
};
vaultSet('shop.test', 'username', 'bot@mail.tm');
vaultSet('shop.test', 'password', 'pw-very-secret-1');
const logs: string[] = [];
const run1 = await runSuite('shop.test', { client: fake as never, log: (s) => logs.push(s), pollSeconds: 0, outcomeWaitMs: 0, budget: 'full' }); // P2 H3: per-flow behaviour
const st = Object.fromEntries(run1.flows.map((f) => [f.id, f.status]));
check('e2e: signup skipped because the vault has an account (no second account)', st.signup === 'skipped' && !bodies.some((b) => b.intent === 'suite-signup'), st);
check('e2e: login retried once and passed (flaky)', st.login === 'pass' && run1.flows.find((f) => f.id === 'login')!.attempts.length === 2 && run1.flows.find((f) => f.id === 'login')!.flaky === true);
check('e2e: unattended approval was denied, never approved', answers.includes('deny') && !answers.some((a) => /^(y|yes|approve)/i.test(a)), answers);
check('e2e: publish blocked by the known human-only step, not retried', st.publish === 'blocked' && run1.flows.find((f) => f.id === 'publish')!.attempts.length === 1);
check('e2e: read-only search has no allowSites, others do', bodies.find((b) => b.intent === 'suite-search')!.allowSites === undefined && Array.isArray(bodies.find((b) => b.intent === 'suite-login')!.allowSites));
check('e2e: every task is a dry-run scenario', bodies.every((b) => b.dryRun === true && b.kind === 'scenario'));
check('e2e: the generated photo path is in the publish goal and exists', (() => { const m = /publish with (\S+\.png)/.exec(String(bodies.find((b) => b.intent === 'suite-publish')!.goal)); return !!m && fs.existsSync(m[1]); })());
check('e2e: report files written and exit code 0', run1.exitCode === 0 && fs.existsSync(run1.file!) && fs.existsSync(run1.markdown!), { code: run1.exitCode, reason: run1.exitReason });
check('e2e: index has the run for the cockpit', lastRuns()[0]?.site === 'shop.test' && suiteStatus()[0]?.last?.counts.pass === 3, suiteStatus());

// second run: login breaks, publish suddenly works and creates a listing → cleanup runs
loginCalls = 10;
script2.login = () => ({ view: { summary: 'broken', data: { created: [] } }, steps: [{ text: 'log in', result: 'fail', note: '500' }], urls: ['https://shop.test/login'] });
script2.publish = () => ({ view: { summary: 'published', data: { created: [{ title: 'TEST – Pikachu', url: 'https://shop.test/l/1' }] } }, steps: [{ text: 'publish', result: 'pass' }], urls: ['https://shop.test/sell', 'https://shop.test/l/1'] });
script2['publish-cleanup'] = pass(['https://shop.test/l/1']);
const run2 = await runSuite('shop.test', { client: fake as never, log: (s) => logs.push(s), pollSeconds: 0, outcomeWaitMs: 0, budget: 'full' }); // P2 H3: per-flow behaviour
const lg = run2.flows.find((f) => f.id === 'login')!;
check('e2e2: login broke since the first run, exit 1', lg.status === 'fail' && lg.change === 'broke' && run2.exitCode === 1, { lg: lg.change, code: run2.exitCode });
check('e2e2: logout and publish skipped (need login)', run2.flows.find((f) => f.id === 'logout')!.status === 'skipped' && run2.flows.find((f) => f.id === 'publish')!.status === 'skipped');
const run3 = await runSuite('shop.test', { client: fake as never, log: (s) => logs.push(s), pollSeconds: 0, outcomeWaitMs: 0, flows: ['publish'], budget: 'full' });
const pb = run3.flows.find((f) => f.id === 'publish')!;
check('e2e3: --flow publish: expected-blocked flow now works, cleanup ran and passed', pb.status === 'pass' && pb.cleanup?.status === 'pass' && run3.partial, pb);
check('e2e3: cleanup task got only the TEST item and allowSites', /TEST – Pikachu/.test(String(bodies[bodies.length - 1].goal)) && Array.isArray(bodies[bodies.length - 1].allowSites));
script2['publish-cleanup'] = () => ({ view: { summary: 'could not', data: { created: [] } }, steps: [{ text: 'delete', result: 'fail' }], urls: ['https://shop.test/l/1'] });
const run4 = await runSuite('shop.test', { client: fake as never, log: (s) => logs.push(s), pollSeconds: 0, outcomeWaitMs: 0, flows: ['publish'], budget: 'full' });
check('e2e4: failed cleanup → exit 1 and leftovers recorded', run4.exitCode === 1 && run4.flows[0].cleanup?.status === 'fail');
const before = bodies.length;
const run5 = await runSuite('shop.test', { client: fake as never, log: (s) => logs.push(s), pollSeconds: 0, outcomeWaitMs: 0, flows: ['publish'], budget: 'full' });
check('e2e5: with leftovers, data-creating flows are refused (no pile-up)', run5.flows[0].status === 'skipped' && /leftovers|earlier run/.test(run5.flows[0].note ?? '') && bodies.length === before);

// lock and pinning
const release = takeLock('shop.test');
check('a second run while one holds the lock is refused', await runSuite('shop.test', { client: fake as never, log: () => {} }).then(() => false, (e) => e instanceof LockHeld));
release();
check('a scheduled run refuses a changed suite file', await runSuite('shop.test', { client: fake as never, log: () => {}, expectHash: '0000000000000000' }).then(() => false, (e) => e instanceof SuiteError && /changed since it was scheduled/.test(e.message)));
check('loadSuite refuses a file for another site', (() => { fs.writeFileSync(path.join(home, 'suites', 'other.test.json'), JSON.stringify(base)); return throws(() => loadSuite('other.test'), /is for shop\.test/); })());
check('vault values never appear in reports', !fs.readdirSync(path.join(home, 'runs', 'suites', 'shop.test')).some((f) => fs.readFileSync(path.join(home, 'runs', 'suites', 'shop.test', f), 'utf8').includes('pw-very-secret-1')) && vaultList('shop.test').length === 2);

fs.rmSync(home, { recursive: true, force: true });
console.log(fails ? `\n${fails} failed` : '\nall passed');
process.exit(fails ? 1 : 0);
