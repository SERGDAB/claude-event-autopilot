// P2 I1: statement ledger + edge probes. Plain script: npx tsx server/i1.test.ts. No network, no
// model: a fake splitter and a fake daemon.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-i1-'));
process.env.AUTOPILOT_HOME = home;
const L = await import('./suites/ledger.js');
const { leanGoal } = await import('./suites/lean.js');
const { parseSuite } = await import('./suites/schema.js');
const { runSuite } = await import('./suites/runner.js');
const { appendLeanStep, readLeanSteps } = await import('./suites/lean-steps.js');
const { makeSuite, specText, AutopilotArm } = await import('./bench/arms.js');
const { verifyMarkdown } = await import('./verify/report.js');

let fails = 0;
const check = (name: string, ok: boolean, extra?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ` -- ${JSON.stringify(extra).slice(0, 600)}` : ''}`); if (!ok) fails++; };

// ---------- statements ----------
const items = L.listItems('Intro line.\n\n- First rule (or\n  more text).\n- Second rule\n  - nested detail\n\nTrailing prose.');
check('list: bullets with continuation and nested lines joined; prose around ignored', items?.length === 2 && items[0].text === 'First rule (or more text).' && items[1].text === 'Second rule nested detail', items);
check('list: fewer than two items is not a list', L.listItems('- only one\n\nprose') === undefined);
check('sentences: fallback split', L.sentences('The cart keeps items. Prices include VAT! Short.').length === 2);

// ---------- probes (generic rules; checked on the bench spec and on a differently worded one) ----------
const p = (t: string, local = true) => L.probesFor(t, { local });
const thr = p('Standard shipping costs 99 NOK and is free when the subtotal is 1000 NOK or more.');
check('probe: threshold -> below / at / above', thr.length === 3 && /just below 1000 NOK/.test(thr[0]) && /at 1000 NOK exactly/.test(thr[1]) && /clearly above 1000/.test(thr[2]), thr);
check('probe: threshold, other wording ("orders over 500 kr")', p('Orders over 500 kr ship for free.').length === 3 && /must not happen yet/.test(p('Orders over 500 kr ship for free.')[1]));
check('probe: a price without a rule is no threshold', p('Express shipping always costs 199 NOK.').length === 0);
const pw = p('Sign up asks for a password of at least 8 characters.');
check('probe: password length below and at (made-up values, local only)', pw.length === 2 && /7 characters \(e\.g\. Test123\)/.test(pw[0]) && /exactly 8 characters \(e\.g\. Test1234\)/.test(pw[1]), pw);
check('probe: no password probe on a non-local host', p('Sign up asks for a password of at least 8 characters.', false).length === 0);
check('probe: length in words ("a minimum of six characters" username)', p('Usernames need a minimum of six characters.').length === 2);
const zip = p('The postal code must be exactly 4 digits.');
check('probe: exact digits -> fewer, more, one letter, leading zero', zip.length === 4 && /^3 digits/.test(zip[0]) && /^5 digits/.test(zip[1]) && /one letter/.test(zip[2]) && /starting with 0/.test(zip[3]), zip);
check('probe: exact digits, other wording (ZIP exactly five digits)', p('A ZIP code has exactly five digits.').length === 4);
const rng = p('The product page shows a quantity field (1 up to the number in stock).');
check('probe: range up to a named bound -> below the minimum and bound + 1', rng.length === 2 && /^0 and a negative/.test(rng[0]) && /number in stock \+ 1/.test(rng[1]), rng);
check('probe: "at least 1 and at most the stock"', p('The quantity is always at least 1 and at most the stock; 0 removes it.').length === 2);
check('probe: cap ("more than the stock")', p('If the cart would hold more than the stock, it holds the stock.').length === 1);
check('probe: case-insensitive search, two wordings', p('Search ignores upper and lower case ("mug" finds "Trail Mug").').length === 2 && p('Search is case-insensitive.').length === 2);
// code review fixes
check('probe: thousands separators ("2,500 NOK or more", "1.000 kr or more") read whole', /just below 2500 NOK/.test(p('Free gift for orders of 2,500 NOK or more.')[0] ?? '') && /just below 1000 kr/.test(p('Free shipping at 1.000 kr or more.')[0] ?? ''), [p('Free gift for orders of 2,500 NOK or more.'), p('Free shipping at 1.000 kr or more.')]);
check('probe: decimals give no made-up boundary; words need a word boundary', p('Discount for 499.50 kr or more.').length === 0 && p('Phone units or more ship free.').length === 0);
check('probe: secrets local only, payment fields never', p('The PIN must be exactly 4 digits.', false).length === 0 && p('The PIN must be exactly 4 digits.').length === 4 && p('The card number has exactly 16 digits.').length === 0 && p('The CVC is exactly 3 digits.').length === 0);
const long = p('An account number of the shop is exactly 11 digits.', true).concat(p('A phone number has exactly 11 digits.'));
check('probe: examples have the stated length (11 digits)', long.some((x) => /^12 digits \(e\.g\. 123456789012\)/.test(x)) && long.some((x) => /starting with 0 \(e\.g\. 02345678901\)/.test(x)), long);
check('probe: "2 characters" grammar ("1 character")', /^1 character \(/.test(p('A code is exactly 2 characters.')[0] ?? ''), p('A code is exactly 2 characters.'));
check('probe: confirmation e-mail is no validity rule', p('A confirmation e-mail with a valid order number is sent.').length === 0);
check('refs: "2.5 kg limit" in text is no id', L.refsOf(undefined, '2.5 kg limit shown', new Set(['2.5'])).ids.length === 0);
check('probe: valid e-mail',p('Email must be a valid address.').length === 1 && p('The checkout asks for name and email.').length === 0);

// ---------- the bench spec ----------
const suite = parseSuite(JSON.stringify(makeSuite('http://bugbash.localhost:9/', specText(), 4)));
check('bench suite: ledger on', suite.ledger === true);
const led = await L.buildLedger(suite.flows.map((f) => ({ id: f.id, goal: f.goal })), { local: true, split: async () => { throw new Error('no model for a list'); } });
const st = led.items.filter((i) => i.kind === 'statement');
const pr = led.items.filter((i) => i.kind === 'probe');
check('bench ledger: 37 statements from the spec bullets, no model call', st.length === 37 && Object.values(led.source).every((s) => s === 'list'), { n: st.length, src: led.source });
check(`bench ledger: probes capped (${pr.length} <= ${L.MAX_PROBES}) and include threshold, password, postal`, pr.length <= L.MAX_PROBES && ['5.2a', '7.1a', '6.2c', '6.2d'].every((id) => pr.some((x) => x.id === id)), pr.map((x) => x.id));
const goal = leanGoal(suite, suite.flows, {}, { ledger: { goals: led.goals, protocol: L.ledgerProtocol(led, { local: true }) } });
check('goal: bullets numbered in place, probes under them, statements not repeated', /- \[5\.2\] Standard shipping/.test(goal) && /  - probe \[5\.2a\] just below 1000 NOK/.test(goal) && (goal.match(/Standard shipping costs 99/g) ?? []).length === 1);
check('goal: protocol (statement arg, one rule at a time, the gate, local test values)', /^LEDGER: /m.test(goal) && /statement: "<id>"/.test(goal) && /breaks exactly one rule/.test(goal) && /finish_task is refused/.test(goal) && /made-up test values/.test(goal));
const back = L.ledgerFromGoal(goal)!;
check('daemon view: the ledger parsed back from the goal (ids, sections, kinds)', back.items.length === led.items.length && back.items.find((i) => i.id === '5.2a')?.section === 'prices-shipping-and-discount' && back.items.find((i) => i.id === '7.1')?.kind === 'statement', back.items.length);
check('daemon view: no LEDGER line, no ledger', L.ledgerFromGoal('## Section "a": x\n- [1.1] y') === undefined);

const ro = await L.buildLedger(suite.flows.map((f) => ({ id: f.id, goal: f.goal })), { local: true, probes: false });
check('read-only group: statements only, no probes', ro.items.every((i) => i.kind === 'statement') && ro.items.length === 37);
check('rank: common diff words do not mark statements', L.rankFocus(led.items, {}, { words: ['cart', 'button', 'page'] }).length === 0);

// ---------- prose sections: one model call, cached by hash; sentences when it fails ----------
let calls = 0;
const split = async (t: string) => { calls++; return t.split('. ').map((s) => s.replace(/\.$/, '')); };
const prose = [{ id: 'p', goal: 'Users can reset a password. The reset link expires after 30 minutes' }];
const a1 = await L.buildLedger(prose, { local: true, split });
const a2 = await L.buildLedger(prose, { local: true, split });
check('prose: split by the model once, then from the cache', calls === 1 && a1.source.p === 'model' && a2.source.p === 'model' && a2.items.length === 2, { calls, a1: a1.items, a2: a2.items });
check('prose: numbered statements listed under the goal', /Statements of this section:\n- \[1\.1\] Users can reset a password/.test(a1.goals.p));
const a3 = await L.buildLedger([{ id: 'q', goal: 'Totally different text here. Another sentence follows now.' }], { local: true, split: async () => { throw new Error('offline'); } });
check('prose: model failure -> sentences', a3.source.q === 'sentences' && a3.items.length === 2, a3);

// ---------- refs, status, gate ----------
const known = new Set(back.items.map((i) => i.id));
check('refs: argument, several ids', JSON.stringify(L.refsOf('5.2, [5.2a]', 'x', known).ids) === '["5.2","5.2a"]');
check('refs: from the text ("[cart] [4.2] ..." and "[6.2c] ...")', L.refsOf(undefined, '[cart] [4.2] quantity 0 kept', known).ids[0] === '4.2' && L.refsOf(undefined, '[6.2c] letter accepted', known).ids[0] === '6.2c');
check('refs: unknown ids reported', JSON.stringify(L.refsOf('9.9,5.2', 'x', known)) === '{"ids":["5.2"],"unknown":["9.9"]}');
const s1 = L.statusOf(['1.1', '1.2', '1.3', '1.4'], [{ result: 'pass', statements: ['1.1', '1.2'] }, { result: 'fail', statements: ['1.2'] }, { result: 'skipped', statements: ['1.3'] }, { result: 'pass', statements: ['1.2'] }]);
check('status: fail wins over pass, skipped is blocked, steps recorded (1-based)', s1.get('1.1')!.status === 'pass' && s1.get('1.2')!.status === 'fail' && JSON.stringify(s1.get('1.2')!.steps) === '[1,2,4]' && s1.get('1.3')!.status === 'blocked' && s1.get('1.4')!.status === 'untested');
const small = { items: [{ id: '1.1', section: 'a', kind: 'statement', text: 'A holds' }, { id: '1.1a', section: 'a', kind: 'probe', text: 'A edge' }, { id: '2.1', section: 'b', kind: 'statement', text: 'B holds' }, { id: '2.2', section: 'b', kind: 'statement', text: 'B2 holds' }], focus: [] as string[] };
check('next: sections with a failure this run come first', JSON.stringify(L.nextUntested(small.items, L.statusOf(small.items.map((i) => i.id), [{ result: 'fail', statements: ['2.1'] }]))) === '["2.2","1.1","1.1a"]');
check('next: focus first', L.nextUntested(small.items, L.statusOf(small.items.map((i) => i.id), []), ['2.2'])[0] === '2.2');
const gs = { refusals: 0, coveredAtLast: 0 };
const g1 = L.finishGate(small, [{ result: 'pass', statements: ['1.1'] }], { msLeft: 20 * 60_000, capMs: 30 * 60_000, state: gs });
check('gate: refuses with the compact ledger and the next items', !!g1 && /3 of 4 ledger items are untested/.test(g1) && /Ledger: 1\.1 pass \(a \?\); 2\.1 \?; 2\.2 \?/.test(g1) && /Next: \[1\.1a\] A edge/.test(g1), g1);
check('gate: no new coverage since the refusal -> finish accepted', L.finishGate(small, [{ result: 'pass', statements: ['1.1'] }, { result: 'pass', statements: ['1.1'] }], { msLeft: 20 * 60_000, capMs: 30 * 60_000, state: gs }) === undefined);
const g2 = L.finishGate(small, [{ result: 'pass', statements: ['1.1'] }, { result: 'fail', statements: ['1.1a'] }], { msLeft: 20 * 60_000, capMs: 30 * 60_000, state: gs });
check('gate: new coverage -> refused again (refusal 2)', !!g2 && /refusal 2 of 3/.test(g2));
check('gate: little time left -> accepted', L.finishGate(small, [], { msLeft: 2.5 * 60_000, capMs: 30 * 60_000, state: { refusals: 0, coveredAtLast: 0 } }) === undefined);
check('gate: all covered -> accepted', L.finishGate(small, ['1.1', '1.1a', '2.1', '2.2'].map((id) => ({ result: 'pass', statements: [id] })), { msLeft: 20 * 60_000, capMs: 30 * 60_000, state: { refusals: 0, coveredAtLast: 0 } }) === undefined);
const gmax = { refusals: L.MAX_REFUSALS, coveredAtLast: 0 };
check('gate: at most MAX_REFUSALS', L.finishGate(small, [{ result: 'pass', statements: ['1.1'] }], { msLeft: 20 * 60_000, capMs: 30 * 60_000, state: gmax }) === undefined);
const greq = { refusals: 3, coveredAtLast: 3 };
check('gate: a requeued task (step log started over) resets the counter', !!L.finishGate(small, [{ result: 'pass', statements: ['1.1'] }], { msLeft: 20 * 60_000, capMs: 30 * 60_000, state: greq }) && greq.refusals === 1);
check('progress line', /^Ledger 1\/4 checked; next \[1\.1a\] A edge/.test(L.progressLine(small, [{ result: 'pass', statements: ['1.1'] }])));

// ---------- rank (history, diff) ----------
const hist: Record<string, { status: 'pass' | 'fail'; runs: number; fails: number; at: string }> = {};
for (const it of led.items) hist[it.key] = { status: 'pass', runs: 1, fails: 0, at: 'x' };
hist[led.items.find((i) => i.id === '5.2a')!.key] = { status: 'fail', runs: 1, fails: 1, at: 'x' };
delete hist[led.items.find((i) => i.id === '2.3')!.key];
const focus = L.rankFocus(led.items, hist as never, { words: ['checkout'] });
check('rank: diff-touched first, then failed last run, then new/changed', focus[0]?.why.startsWith('changed in the diff') && focus.some((f) => f.id === '5.2a' && /failed on the last run/.test(f.why)) && focus.some((f) => f.id === '2.3' && /new or changed/.test(f.why)), focus);
check('rank: nothing to rank on a first run without a diff', L.rankFocus(led.items, {}).length === 0);

// ---------- the real report_step / finish_task of a ledger task ----------
{
  const { createInternalTools } = await import('./internal-tools.js');
  const { createFrameStream } = await import('./frames.js');
  const { createRedactor } = await import('./redact.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const bus = { emit: () => {}, subscribe: () => () => {}, backlog: () => [] };
  const g = ['LEDGER: test', '## Section "a": A', '- [1.1] A holds', '  - probe [1.1a] A edge', '## Section "b": B', '- [2.1] B holds'].join('\n');
  let finished = false;
  const task = { id: 't_i1a', goal: g, source: 'claude_code', kind: 'scenario', diet: 'lean', params: { leanSections: ['a', 'b'] }, state: 'running', createdAt: 1, startedAt: Date.now(), timeoutMs: 30 * 60_000, domains: [] };
  const ctl = { task, signal: new AbortController().signal, setState() {}, ask: async () => '', approve: async () => ({ decision: 'denied' }), scopes: () => [], finish() { finished = true; }, fail() {}, addDomain() {} };
  const it = createInternalTools({ bus, redactor: createRedactor(), frames: createFrameStream(bus as never), getCtl: () => ctl, getDomain: () => undefined } as never);
  const [x, y] = InMemoryTransport.createLinkedPair();
  await (it as { server: { instance: { connect(t: unknown): Promise<void> } } }).server.instance.connect(x);
  const c = new Client({ name: 't', version: '1' });
  await c.connect(y);
  type R = { isError?: boolean; content: { text?: string }[] };
  const r1 = await c.callTool({ name: 'report_step', arguments: { text: 'A ok', result: 'pass', section: 'a', statement: '1.1' } }) as R;
  const bad = await c.callTool({ name: 'report_step', arguments: { text: 'x', result: 'pass', section: 'a', statement: '7.7' } }) as R;
  const f1 = await c.callTool({ name: 'finish_task', arguments: { summary: 's', data: { bugs: [] } } }) as R;
  await c.callTool({ name: 'report_step', arguments: { text: '[1.1a] edge broken', result: 'fail', note: 'n', section: 'a' } });
  await c.callTool({ name: 'report_step', arguments: { text: 'B ok', result: 'pass', section: 'b', statement: '2.1' } });
  const f2 = await c.callTool({ name: 'finish_task', arguments: { summary: 's', data: { bugs: [] } } }) as R;
  await c.close();
  const log = readLeanSteps('t_i1a') ?? [];
  check('report_step: ids recorded in the step log; reply carries the ledger line', JSON.stringify(log.map((s) => s.statements)) === '[["1.1"],["1.1a"],["2.1"]]' && /Ledger 1\/3 checked; next \[1\.1a\]/.test(r1.content[0]?.text ?? ''), { log, r1 });
  check('report_step: an unknown id is refused, nothing recorded', !!bad.isError && /Unknown statement id/.test(bad.content[0]?.text ?? '') && log.length === 3);
  check('finish_task: refused while untested and time is left, then accepted when all are checked', !!f1.isError && /not accepted yet/.test(f1.content[0]?.text ?? '') && !f2.isError && finished, { f1, f2 });
}

// ---------- runSuite end to end (fake daemon): ledger in the goal, rows, report, history, focus next run ----------
fs.mkdirSync(path.join(home, 'suites'), { recursive: true });
fs.writeFileSync(path.join(home, 'suites', 'shop.localhost.json'), JSON.stringify({
  version: 1, site: 'shop.localhost', startUrl: 'http://shop.localhost:8080/', account: 'fresh-local', ledger: true,
  flows: [
    { id: 'cart', title: 'Cart', goal: 'Check:\n- The cart total is the sum of the lines.\n- Shipping is free from 500 NOK.', allowSite: true },
    { id: 'acct', title: 'Account', goal: 'Check:\n- Sign up needs a password of at least 8 characters.\n- Log out works.', allowSite: true },
  ],
}));
const bodies: Record<string, unknown>[] = [];
let n = 0;
let steps: { section: string; text: string; result: string; statements?: string[]; note?: string }[] = [];
const fake = {
  async create(body: Record<string, unknown>) {
    bodies.push(body);
    const id = `t_i1${++n}`;
    const t0 = Date.now();
    fs.mkdirSync(path.join(home, 'runs', id), { recursive: true });
    for (const [k, s] of steps.entries()) appendLeanStep(id, { ts: t0 + (k + 1) * 100, ...s });
    fs.writeFileSync(path.join(home, 'runs', id, 'evidence.jsonl'), '');
    fs.appendFileSync(path.join(home, 'runs', 'outcomes.jsonl'), JSON.stringify({ taskId: id, ok: true, modelCalls: 40, costUsd: 0.5 }) + '\n');
    return id;
  },
  async get(id: string) { return { id, state: 'done', summary: 'done', data: { bugs: [{ section: 'cart', statement: '1.2b', title: 'free shipping wrong', expected: 'free', actual: '99' }], created: [] } }; },
  async answer() {}, async cancel() {},
};
steps = [
  { section: 'cart', text: 'total ok', result: 'pass', statements: ['1.1'] },
  { section: 'cart', text: 'shipping rule', result: 'pass', statements: ['1.2', '1.2a', '1.2c'] },
  { section: 'cart', text: 'at 500 not free', result: 'fail', statements: ['1.2b'], note: 'expected free at 500, got 99' },
  { section: 'acct', text: '7 char password accepted', result: 'fail', statements: ['2.1a'], note: 'no error' },
  { section: 'acct', text: 'sign up ok', result: 'pass', statements: ['2.1', '2.1b'] },
];
const run1 = await runSuite('shop.localhost', { client: fake as never, log: () => {}, pollSeconds: 0, outcomeWaitMs: 0 });
const g1b = String(bodies[0]?.goal ?? '');
check('e2e: the lean goal carries the ledger (numbered, probes, protocol)', /^LEDGER: /m.test(g1b) && /- \[1\.2\] Shipping is free from 500 NOK/.test(g1b) && /probe \[2\.1a\]/.test(g1b) && !/Check these first/.test(g1b), g1b.slice(0, 400));
check('e2e: task params carry no ledger (it is in the goal)', JSON.stringify(bodies[0]?.params) === '{"leanSections":["cart","acct"],"leanNeeds":[]}', bodies[0]?.params); // P2 J1: + the walk's tool needs
const rows = run1.lean?.[0]?.ledger ?? [];
const sOf = (id: string) => rows.find((r) => r.id === id)?.status;
check('e2e: ledger rows with status and steps; unreported -> not reached', sOf('1.2b') === 'fail' && sOf('2.1a') === 'fail' && sOf('1.1') === 'pass' && sOf('2.2') === 'not-reached' && JSON.stringify(rows.find((r) => r.id === '1.2b')?.steps) === '[3]', rows);
const md = fs.readFileSync(run1.markdown!, 'utf8');
check('e2e: suite markdown has the ledger table', /## Statement ledger \(task t_i11\)/.test(md) && /\| 1\.2 \| Shipping is free from 500 NOK\. \| fail \|/.test(md) && /not reached/.test(md), md.slice(0, 1500));
check('e2e: history saved per site', Object.keys(L.readHistory('shop.localhost')).length >= 6);
bodies.length = 0; steps = [];
await runSuite('shop.localhost', { client: fake as never, log: () => {}, pollSeconds: 0, outcomeWaitMs: 0 });
const g2b = String(bodies[0]?.goal ?? '');
check('e2e: next run checks failed statements first', /Check these first \(1\.2b: failed on the last run; 2\.1a: failed on the last run/.test(g2b), /Check these first.*$/m.exec(g2b)?.[0]);
check('e2e: a statement not reached last run is not "new or changed"', !/2\.2: new or changed/.test(g2b), /Check these first.*$/m.exec(g2b)?.[0]);
const run3 = await runSuite('shop.localhost', { client: fake as never, log: () => {}, pollSeconds: 0, outcomeWaitMs: 0, ledger: false });
check('e2e: ledger off -> no ledger', !run3.lean?.[0]?.ledger && !/^LEDGER/m.test(String(bodies[bodies.length - 1]?.goal)));

// ---------- verify markdown: ledger table, escaped ----------
const vmd = verifyMarkdown({ version: 1, startedAt: '2026-12-03T00:00:00Z', finishedAt: '2026-12-03T00:01:00Z', cwd: '.', base: 'main', mergeBase: 'abcdef12', target: 'http://x.localhost/', targetLocal: true, rows: [], counts: { pass: 0, fail: 0, 'cannot-tell': 0 }, exitCode: 0, exitReason: 'ok', files: [], notRun: [], proposedFlows: [], nothingToVerify: false, timedOut: false, modelCalls: 0, costUsd: 0,
  ledger: [{ id: '1.1', section: 'a', kind: 'statement', text: 'Pipes | and <b>tags</b> @someone', status: 'fail', steps: [2] }, { id: '1.1a', section: 'a', kind: 'probe', text: 'p', status: 'pass', steps: [3] }] } as never);
check('verify markdown: ledger table, escaped', /Statement ledger/.test(vmd) && /\| 1\.1 \| Pipes \\\| and &lt;b&gt;tags&lt;\/b&gt; @​someone \| fail \| a pass \|/.test(vmd), vmd.slice(-500));

// ---------- bench: failed ledger steps no bug names are findings (own text, never the probe text) ----------
{
  const arm = new AutopilotArm({ model: 'sonnet', minutesPerFlow: 4, log: () => {} }) as unknown as { home: string; daemon: (m: string, p: string) => Promise<unknown>; suiteFindings(run: unknown): Promise<{ findings: { title: string; text: string; flow?: string }[] }> };
  arm.home = home;
  arm.daemon = async () => ({ data: { bugs: [{ section: 'cart', statement: '1.2b', title: 'free shipping wrong', expected: 'free', actual: '99' }] } });
  const tid = 't_i11';
  const r = await arm.suiteFindings({ flows: [{ id: 'cart', status: 'fail', shared: tid, attempts: [{ taskId: tid, steps: [] }] }, { id: 'acct', status: 'fail', shared: tid, attempts: [{ taskId: tid, steps: [] }] }] });
  const titles = r.findings.map((f) => f.title);
  check('bench: bugs once + the failed ledger step no bug names (2.1a), not the one a bug names (1.2b)', r.findings.length === 2 && titles.includes('free shipping wrong') && titles.includes('7 char password accepted') && r.findings.find((f) => f.title === '7 char password accepted')?.flow === 'acct', r.findings);
  check('bench: the probe text is never a finding', !r.findings.some((f) => /made-up test password/.test(f.title + f.text)));
}

console.log(fails ? `\n${fails} check(s) FAILED` : '\nall i1 checks passed');
process.exit(fails ? 1 : 0);
