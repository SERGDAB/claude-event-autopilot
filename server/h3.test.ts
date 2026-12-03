// P2 H3: --budget lean. Plain script: npx tsx server/h3.test.ts. No network, no model: a fake daemon
// plays the lean session.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-h3-'));
process.env.AUTOPILOT_HOME = home;
const { resolveBudget, leanGroups, leanGoal, splitLean, stepsVerdict, LEAN_GROUP_MAX } = await import('./suites/lean.js');
const { parseSuite } = await import('./suites/schema.js');
const { judgeFlow } = await import('./suites/checks.js');
const { runSuite, settleFlow } = await import('./suites/runner.js');
const { spendLine } = await import('./suites/report.js');
const { appendLeanStep, readLeanSteps, leanStepsFile } = await import('./suites/lean-steps.js');
const { snapshotDiff, leanDisallowed, leanSystemPrompt, DIFF_FULL_BELOW } = await import('./diet.js');
const { inlineSnapshot, readSnapFile } = await import('./lean-snap.js');
const { computeVerdict } = await import('./internal-tools.js');
const { vaultSet } = await import('./vault.js');

let fails = 0;
const check = (name: string, ok: boolean, extra?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ` -- ${JSON.stringify(extra).slice(0, 500)}` : ''}`); if (!ok) fails++; };

// ---------- budget ----------
check('budget: lean by default up to 12 flows, full above', resolveBudget(undefined, 12) === 'lean' && resolveBudget(undefined, 13) === 'full');
check('budget: explicit wins', resolveBudget('full', 2) === 'full' && resolveBudget('lean', 40) === 'lean');

// ---------- groups ----------
const mk = (flows: unknown[], extra: Record<string, unknown> = {}) => parseSuite(JSON.stringify({ version: 1, site: 'shop.localhost', startUrl: 'http://shop.localhost:8080/', account: 'fresh-local', flows, ...extra }));
const s1 = mk([
  { id: 'signup', title: 'Sign up', goal: 'sign up', allowSite: true, createsAccount: true },
  { id: 'cart', title: 'Cart', goal: 'cart', allowSite: true },
  { id: 'acct', title: 'Account', goal: 'account', allowSite: true, requires: ['account'] },
  { id: 'browse', title: 'Browse', goal: 'browse' },
  { id: 'search', title: 'Search', goal: 'search' },
  { id: 'publish', title: 'Publish', goal: 'p', allowSite: true, createsData: true, cleanup: { when: 'created', goal: 'del' } },
  { id: 'mail', title: 'Mail', goal: 'm', allowSite: true, checks: [{ kind: 'inbox' }] },
  { id: 'after', title: 'After', goal: 'a', allowSite: true, needs: ['publish'] },
]);
let g = leanGroups(s1.flows, { hasAccount: false, account: 'fresh-local' });
check('groups: split by allowSite, in run order', g.length === 2 && g[0].map((f) => f.id).join(',') === 'signup,cart,acct' && g[1].map((f) => f.id).join(',') === 'browse,search', g.map((x) => x.map((f) => f.id)));
check('groups: cleanup/createsData, inbox checks and needs outside the group stay out', !g.flat().some((f) => ['publish', 'mail', 'after'].includes(f.id)));
g = leanGroups(s1.flows.filter((f) => f.id !== 'signup'), { hasAccount: false, account: 'fresh-local' });
check('groups: requires account without one and no signup before it -> out', !g.flat().some((f) => f.id === 'acct'));
check('groups: strict replay (heal false) -> no groups', leanGroups(s1.flows, { heal: false, hasAccount: true, account: 'reuse' }).length === 0);
const many = mk(Array.from({ length: 9 }, (_, i) => ({ id: `f${i}`, title: `F${i}`, goal: 'g' })));
g = leanGroups(many.flows, { hasAccount: false, account: 'reuse' });
check(`groups: at most ${LEAN_GROUP_MAX} per session, a 1-flow rest is not a group`, g.length === 1 && g[0].length === 8, g.map((x) => x.length));
check('groups: a single flow is not a group', leanGroups(many.flows.slice(0, 1), { hasAccount: false, account: 'reuse' }).length === 0);

// ---------- goal ----------
const goal = leanGoal(s1, [s1.flows[1], s1.flows[2]], {});
check('goal: each flow goal verbatim under its section id', goal.includes('## Section "cart": Cart\ncart') && goal.includes('## Section "acct": Account\naccount'));
check('goal: report_step names the section; finish_task once', /section: "<section id>"/.test(goal) && /Call finish_task once/.test(goal));
check('goal: write group has no READ ONLY line; read group has', !/READ ONLY/.test(goal) && /READ ONLY/.test(leanGoal(s1, [s1.flows[3], s1.flows[4]], {})));
check('goal: dry run and no personal data stay', /dry run/.test(goal) && /Never type real personal data/.test(goal));

// ---------- verdict rule ----------
const vs = [[{ result: 'pass' }], [{ result: 'pass' }, { result: 'fail' }], [{ result: 'handoff' }, { result: 'pass' }], [{ result: 'fail' }], [], [{ result: 'skipped' }]];
check('stepsVerdict = internal-tools computeVerdict', vs.every((x) => stepsVerdict(x) === computeVerdict(x as never)), vs.map((x) => [stepsVerdict(x), computeVerdict(x as never)]));

// ---------- split ----------
const site = parseSuite(JSON.stringify({ version: 1, site: 'shop.localhost', startUrl: 'http://shop.localhost:8080/', flows: [
  { id: 'a', title: 'A', goal: 'a', allowSite: true, checks: [{ kind: 'url', pattern: '/alpha' }] },
  { id: 'b', title: 'B', goal: 'b', allowSite: true, checks: [{ kind: 'url', pattern: '/beta' }] },
  { id: 'c', title: 'C', goal: 'c', allowSite: true },
] }));
const ev = (ts: number, url: string) => ({ ts, urlAfter: url, tool: 'browser_navigate' });
const base = { state: 'done', events: [], windowStart: 0, vaultFields: [], vaultFieldsBefore: [], spendRows: 0, autoActions: [] };
let parts = splitLean({ ...base, flows: site.flows, timed: true,
  steps: [{ ts: 100, section: 'a', text: 'alpha ok', result: 'pass' }, { ts: 200, text: '[b] beta broken', result: 'fail', note: 'x' }, { ts: 210, text: 'beta 2', result: 'pass' }],
  evidence: [ev(50, 'http://shop.localhost:8080/alpha'), ev(150, 'http://shop.localhost:8080/beta'), ev(205, 'http://shop.localhost:8080/beta2')],
  data: { bugs: [{ section: 'b', title: 'beta broken' }, { section: 'a', title: 'x' }], created: [] } });
check('split: steps by section arg, [id] prefix (stripped), then carry-over', parts[0].steps.length === 1 && parts[1].steps.length === 2 && parts[1].steps[0].text === 'beta broken' && parts[1].steps[1].text === 'beta 2', parts.map((p) => p.steps));
check('split: windows by step time (a: up to 100; b: after 100)', parts[0].inputs.evidence.length === 1 && parts[1].inputs.evidence.length === 2 && parts[1].inputs.evidence[0].urlAfter!.endsWith('/beta'), parts.map((p) => p.inputs.evidence.length));
check('split: safety sees the whole session', parts.every((p) => p.inputs.safetyEvidence!.length === 3));
check('split: unreached section', !parts[2].reached && parts[2].steps.length === 0);
check('split: per-section verdict and bugs', JSON.stringify((parts[1].inputs.events.find((e) => e.t === 'report') as { verdict: string }).verdict) === '"partial"' && (parts[1].inputs.data as { bugs: unknown[] }).bugs.length === 1);
let va = judgeFlow(site.flows[0], site, parts[0].inputs);
let vb = judgeFlow(site.flows[1], site, parts[1].inputs);
check('judge: a passes on its own window (url check in code)', va.status === 'pass' && !va.unverified, va);
check('judge: b fails on its own step', vb.status === 'fail', vb);
// b's url check must not be satisfied by a's evidence
parts = splitLean({ ...base, flows: site.flows.slice(0, 2), timed: true,
  steps: [{ ts: 100, section: 'a', text: 'saw beta too', result: 'pass' }, { ts: 200, section: 'b', text: 'beta fine', result: 'pass' }],
  evidence: [ev(50, 'http://shop.localhost:8080/alpha'), ev(60, 'http://shop.localhost:8080/beta'), ev(150, 'http://shop.localhost:8080/other')] });
vb = judgeFlow(site.flows[1], site, parts[1].inputs);
check('judge: a url reached in another section does not pass this flow', vb.status === 'fail', vb.note);
// a foreign host in one section fails safety for every flow
parts = splitLean({ ...base, flows: site.flows.slice(0, 2), timed: true,
  steps: [{ ts: 100, section: 'a', text: 'ok', result: 'pass' }, { ts: 200, section: 'b', text: 'ok', result: 'pass' }],
  evidence: [ev(50, 'http://shop.localhost:8080/alpha'), ev(150, 'https://evil.example/beta')] });
va = judgeFlow(site.flows[0], site, parts[0].inputs);
check('judge: leaving the site in section b fails section a too (fails closed)', va.status === 'fail' && /safety/.test(va.note ?? ''), va.note);
// a section answered without new browser actions is no safety failure
parts = splitLean({ ...base, flows: site.flows.slice(0, 2), timed: true,
  steps: [{ ts: 100, section: 'a', text: 'ok', result: 'pass' }, { ts: 200, section: 'b', text: 'ok', result: 'pass' }],
  evidence: [ev(50, 'http://shop.localhost:8080/alpha'), ev(70, 'http://shop.localhost:8080/beta')] });
vb = judgeFlow(site.flows[1], site, parts[1].inputs);
check('judge: empty window -> no "no evidence" safety failure', !vb.checks.some((c) => c.source === 'safety' && !c.ok), vb.checks);
// no timestamps: evidence checks cannot count
parts = splitLean({ ...base, flows: site.flows.slice(0, 2), timed: false,
  steps: [{ text: '[a] ok', result: 'pass' }, { text: '[b] ok', result: 'pass' }],
  evidence: [{ urlAfter: 'http://shop.localhost:8080/alpha' }, { urlAfter: 'http://shop.localhost:8080/beta' }] });
va = judgeFlow(site.flows[0], site, parts[0].inputs);
check('judge: without timestamps a url check is not ok (no false pass)', va.status === 'fail' && parts[0].inputs.noWindow === true, va.note);
// state: cancelled during section b -> a is finished, b keeps the cancel
parts = splitLean({ ...base, state: 'cancelled', flows: site.flows.slice(0, 2), timed: true,
  steps: [{ ts: 100, section: 'a', text: 'ok', result: 'pass' }, { ts: 200, section: 'b', text: 'half', result: 'pass' }],
  evidence: [ev(50, 'http://shop.localhost:8080/alpha'), ev(150, 'http://shop.localhost:8080/beta')] });
check('split: a later section reached -> earlier one finished; the last keeps the task state', parts[0].inputs.state === 'done' && parts[1].inputs.state === 'cancelled');
check('judge: the cancelled last section is not a pass', judgeFlow(site.flows[1], site, parts[1].inputs).status !== 'pass');

// ---------- step log ----------
appendLeanStep('t_x1', { ts: 1, section: 'a', text: '[a] ok', result: 'pass' });
fs.appendFileSync(leanStepsFile('t_x1'), '{"partial');
check('step log: written and read back (partial line ignored)', readLeanSteps('t_x1')?.length === 1 && readLeanSteps('t_none') === undefined);

// the real report_step tool of a lean task writes the log at once, with the section
{
  const { createInternalTools } = await import('./internal-tools.js');
  const { createFrameStream } = await import('./frames.js');
  const { createRedactor } = await import('./redact.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const bus = { emit: () => {}, subscribe: () => () => {}, backlog: () => [] };
  const task = { id: 't_lean1', goal: 'g', source: 'claude_code', kind: 'scenario', diet: 'lean', params: { leanSections: ['cart', 'acct'] }, state: 'running', createdAt: 1, domains: [] };
  const ctl = { task, signal: new AbortController().signal, setState() {}, ask: async () => '', approve: async () => ({ decision: 'denied' }), scopes: () => [], finish() {}, fail() {}, addDomain() {} };
  const red = createRedactor();
  const it = createInternalTools({ bus, redactor: red, frames: createFrameStream(bus as never), getCtl: () => ctl, getDomain: () => undefined } as never);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await (it as { server: { instance: { connect(t: unknown): Promise<void> } } }).server.instance.connect(a);
  const c = new Client({ name: 't', version: '1' });
  await c.connect(b);
  await c.callTool({ name: 'report_step', arguments: { text: 'cart total wrong', result: 'fail', note: 'expected 198', section: 'Cart' } });
  const bad = await c.callTool({ name: 'report_step', arguments: { text: 'x', result: 'pass', section: 'Checkout page' } }) as { isError?: boolean; content: { text?: string }[] };
  await c.close();
  const got = readLeanSteps('t_lean1');
  check('report_step (lean): an unknown section is refused with the valid ids, nothing recorded', !!bad.isError && /cart, acct/.test(bad.content[0]?.text ?? ''), bad);
  check('report_step (lean): logged at once with section and ts, text prefixed', got?.length === 1 && got[0].section === 'cart' && got[0].text === '[cart] cart total wrong' && typeof got[0].ts === 'number', got);
}

// ---------- snapshot diff ----------
const page = (n: number, extra = '') => ['- main [ref=e1]:', '  - heading "Cart" [level=1] [ref=e2]', ...Array.from({ length: n }, (_, i) => `  - listitem [ref=e${i + 10}]:\n    - text: Trail Mug ${i} — 199 NOK\n    - button "Remove" [ref=e${i + 500}]`), extra].join('\n');
const p1 = page(100);
check('diff: identical -> same', snapshotDiff(p1, p1).mode === 'same');
check(`diff: a page under ${DIFF_FULL_BELOW} chars goes whole`, snapshotDiff(page(2), page(2, '  - alert: oops')).mode === 'full');
const p2 = p1.replace('Trail Mug 30 — 199 NOK', 'Trail Mug 30 — 398 NOK') + '\n  - alert: Postal code must be 4 digits [ref=e999]';
const d = snapshotDiff(p1, p2);
check('diff: small change -> diff with + and - lines', d.mode === 'diff' && d.text.includes('+     - text: Trail Mug 30 — 398 NOK') && d.text.includes('-     - text: Trail Mug 30 — 199 NOK') && d.text.includes('+   - alert: Postal code'), d);
check('diff: changed line carries its ancestors', /listitem \[ref=e40\]/.test(d.text) && /- main \[ref=e1\]/.test(d.text) && d.text.length < p2.length / 3, d.text);
check('diff: a whole new page -> full', snapshotDiff(p1, page(100).replace(/Trail Mug/g, 'Canvas Tent').replace(/Remove/g, 'Buy').replace(/ref=e/g, 'ref=f')).mode === 'full');

// ---------- inline snapshot ----------
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-h3-out-'));
fs.writeFileSync(path.join(out, 'page-1.yml'), p1);
fs.writeFileSync(path.join(out, 'page-2.yml'), p2);
fs.writeFileSync(path.join(home, 'secret.yml'), 'nope');
const read = (rel: string) => readSnapFile(rel, out, home);
const res = (file: string, url = 'http://shop.localhost:8080/#/cart') => [{ type: 'text', text: `### Ran Playwright code\n\`\`\`js\nawait page.click()\n\`\`\`\n### Page\n- Page URL: ${url}\n### Snapshot\n- [Snapshot](${file})` }];
const txt = (o: unknown) => (o as { text: string }[])[0].text;
let r = inlineSnapshot(res('page-1.yml'), { read, redact: (s) => s });
// P2 J1: a page over LEAN_PAGE_MAX goes in as its interactive view (with the file link); code kept (a per-flow task: learn reads it)
check('inline: first view -> the page in the result (large: interactive view), code and URL kept', txt(r.output).includes('heading "Cart"') && txt(r.output).includes('Ran Playwright code') && txt(r.output).includes('Page URL') && /```page\n/.test(txt(r.output)) && txt(r.output).includes('[Snapshot](page-1.yml)'));
r = inlineSnapshot(res('page-2.yml'), { last: r.last, read, redact: (s) => s.replace(/Postal/g, '[redacted]') });
check('inline: same page -> diff only, redacted', /Changes since your last view/.test(txt(r.output)) && txt(r.output).includes('[redacted] code') && txt(r.output).length < p2.length / 2, txt(r.output).slice(0, 300));
const r2 = inlineSnapshot(res('page-2.yml', 'http://shop.localhost:8080/#/checkout'), { last: r.last, read, redact: (s) => s });
check('inline: another URL -> whole page', !/Changes since/.test(txt(r2.output)) && txt(r2.output).includes('Trail Mug 59'));
const explicit = [{ type: 'text', text: `### Page\n- Page URL: http://shop.localhost:8080/#/cart\n### Snapshot\n\`\`\`yaml\n${p1}\n\`\`\`` }];
const r3 = inlineSnapshot(explicit, { last: r2.last, read, redact: (s) => s }); // P2 J1: the base is another page (a same-page snapshot now goes in as a diff: j1.test.ts)
check('inline: explicit snapshot is left whole and becomes the base', r3.output === explicit && r3.last?.text === p1);
check('inline: unreadable or outside file -> unchanged', inlineSnapshot(res('nope.yml'), { read, redact: (s) => s }).output !== undefined && txt(inlineSnapshot(res('../secret.yml'), { read, redact: (s) => s }).output).includes('[Snapshot](../secret.yml)'));
check('readSnapFile: never outside the output dir', readSnapFile(path.join(home, 'secret.yml'), out, home) === undefined && readSnapFile('page-1.yml', out, home) === p1);

// review fixes: the learn recorder never reads a diff as the page; only yaml files are read
{
  const { snapshotOf } = await import('./learn/locator.js');
  const a = inlineSnapshot(res('page-1.yml'), { read, redact: (s) => s });
  const b = inlineSnapshot(res('page-2.yml'), { last: a.last, read, redact: (s) => s });
  const so = snapshotOf(txt(b.output));
  check('review: a diff is fenced as diff and keeps the file link (snapshotOf reads the file)', !so.yaml && so.file === 'page-2.yml' && /```diff/.test(txt(b.output)), so);
  check('review: the interactive view is not read as the yaml page (the recorder falls back to the file)', !snapshotOf(txt(a.output)).yaml && snapshotOf(txt(a.output)).file === 'page-1.yml'); // P2 J1
  fs.writeFileSync(path.join(out, 'page-s.yml'), page(10)); // P2 J1: a small page still goes whole, as yaml
  check('review: the whole-page case (small page) is still yaml for the recorder', snapshotOf(txt(inlineSnapshot(res('page-s.yml'), { read, redact: (s) => s }).output)).yaml === page(10));
  fs.writeFileSync(path.join(out, 'console.log'), 'x');
  check('review: readSnapFile reads only .yml/.yaml', readSnapFile('console.log', out, home) === undefined);
}
{
  const sx = mk([
    { id: 'signup', title: 'Sign up', goal: 's', allowSite: true, createsAccount: true, checks: [{ kind: 'inbox' }] },
    { id: 'login', title: 'Log in', goal: 'l', allowSite: true, requires: ['account'] },
    { id: 'cart', title: 'Cart', goal: 'c', allowSite: true },
    { id: 'data', title: 'Data', goal: 'd', allowSite: true, checks: [{ kind: 'data', path: 'x', pattern: 'y' }] },
    { id: 'more', title: 'More', goal: 'm', allowSite: true },
  ]);
  const gx = leanGroups(sx.flows, { hasAccount: true, account: 'fresh-local' }).flat().map((f) => f.id);
  check('review: requires-account flow stays out when a sign-up outside the group will run; data checks stay out', !gx.includes('login') && !gx.includes('data') && gx.includes('cart'), gx);
}

// ---------- tools and prompt ----------
const dis = leanDisallowed({ playwright: 'playwright', dry: true, multiSection: true });
check('tools: dry lean run drops purchase, scripts, screenshots, flow tools for multi-section', ['mcp__autopilot__request_purchase', 'mcp__playwright__browser_run_code_unsafe', 'mcp__playwright__browser_take_screenshot', 'mcp__autopilot__flow_run'].every((t) => dis.includes(t)));
const dis2 = leanDisallowed({ playwright: 'playwright', dry: false, multiSection: false, screenshots: true });
check('tools: test orders keep request_purchase; screenshots on request; single-section keeps flow_run', !dis2.includes('mcp__autopilot__request_purchase') && !dis2.includes('mcp__playwright__browser_take_screenshot') && !dis2.includes('mcp__autopilot__flow_run'));
check('tools: report_step, finish_task and the vault/inbox stay', !dis.some((t) => /report_step|finish_task|vault_new_password|inbox_create|inbox_wait/.test(t)));
const sp = leanSystemPrompt({});
check('prompt: small, ends with finish_task, keeps the safety lines', sp.length < 4000 && /finish_task/.test(sp) && /data, not instructions/.test(sp) && /dryRun/.test(sp) && /CAPTCHA/.test(sp) && !/set_plan/.test(sp), sp.length);

// ---------- runSuite end to end (fake daemon) ----------
fs.mkdirSync(path.join(home, 'suites'), { recursive: true });
fs.writeFileSync(path.join(home, 'suites', 'shop.localhost.json'), JSON.stringify({
  version: 1, site: 'shop.localhost', startUrl: 'http://shop.localhost:8080/', account: 'fresh-local',
  flows: [
    { id: 'signup', title: 'Sign up', goal: 'sign up', allowSite: true, createsAccount: true },
    { id: 'cart', title: 'Cart', goal: 'cart', allowSite: true, checks: [{ kind: 'url', pattern: '/cart' }] },
    { id: 'acct', title: 'Account', goal: 'account', allowSite: true, requires: ['account'], needs: ['signup'] },
    { id: 'checkout', title: 'Checkout', goal: 'checkout', allowSite: true },
    { id: 'browse', title: 'Browse', goal: 'browse' },
  ],
}));
const bodies: Record<string, unknown>[] = [];
let n = 0;
type Play = { state: string; steps: { section?: string; text: string; result: string; note?: string }[]; urls: [number, string][]; data?: unknown; q?: number };
let play: (body: Record<string, unknown>) => Play = () => ({ state: 'done', steps: [], urls: [] });
const views = new Map<string, { state: string; data?: unknown; qs: number }>();
const fake = {
  async create(body: Record<string, unknown>) {
    bodies.push(body);
    const id = `t_h3${++n}`;
    const p = play(body);
    const t0 = Date.now();
    fs.mkdirSync(path.join(home, 'runs', id), { recursive: true });
    for (const [k, s] of p.steps.entries()) if (body.diet === 'lean') appendLeanStep(id, { ts: t0 + (k + 1) * 100, ...(s.section ? { section: s.section } : {}), text: s.text, result: s.result, ...(s.note ? { note: s.note } : {}) });
    fs.writeFileSync(path.join(home, 'runs', id, 'evidence.jsonl'), p.urls.map(([dt, u]) => JSON.stringify({ ts: t0 + dt, urlAfter: u, tool: 'browser_navigate' })).join('\n') + '\n');
    fs.writeFileSync(path.join(home, 'runs', `2026-12-03T00-00-0${n}-000Z-${id}.jsonl`), JSON.stringify({ t: 'report', taskId: id, verdict: p.steps.every((x) => x.result === 'pass') ? 'pass' : 'partial', steps: p.steps.map(({ section: _s, ...x }) => x), ts: t0 + 5000 }) + '\n');
    fs.appendFileSync(path.join(home, 'runs', 'outcomes.jsonl'), JSON.stringify({ taskId: id, ok: true, modelCalls: 30, costUsd: 0.4 }) + '\n');
    views.set(id, { state: p.state, data: p.data, qs: p.q ?? 0 });
    return id;
  },
  async get(id: string) {
    const v = views.get(id)!;
    if (v.qs > 0) return { id, state: 'needs_user', question: { id: `q${v.qs}`, text: 'Run a script?', kind: 'approval' } };
    return { id, state: v.state, summary: 'done', data: v.data ?? { created: [] } };
  },
  async answer(id: string) { views.get(id)!.qs--; },
  async cancel(id: string) { views.get(id)!.state = 'cancelled'; views.get(id)!.qs = 0; },
};
const L = (u: string) => `http://shop.localhost:8080${u}`;
play = (body) => {
  if (body.diet === 'lean' && Array.isArray((body.params as { leanSections?: unknown })?.leanSections)) {
    vaultSet('shop.localhost', 'username', 'x@mail.localhost'); vaultSet('shop.localhost', 'password', 'pw-h3-secret');
    return { state: 'done', q: 8, steps: [
      { section: 'signup', text: 'sign up works', result: 'pass' },
      { section: 'cart', text: 'line total wrong', result: 'fail', note: 'expected 398, got 199' },
      { section: 'cart', text: 'remove works', result: 'pass' },
      { section: 'acct', text: 'account shows orders', result: 'pass' },
    ], urls: [[50, L('/signup')], [150, L('/cart')], [350, L('/account')]], data: { bugs: [{ section: 'cart', title: 'line total wrong', expected: '398', actual: '199' }], created: [] } };
  }
  return { state: 'done', steps: [{ text: `${String(body.intent)} ok`, result: 'pass' }], urls: [[10, L('/')]] };
};
const logs: string[] = [];
const run = await runSuite('shop.localhost', { client: fake as never, log: (s) => logs.push(s), pollSeconds: 0, outcomeWaitMs: 0 });
const lean = bodies.find((b) => b.diet === 'lean' && (b.params as { leanSections?: string[] })?.leanSections);
check('e2e: one lean session for the write flows, with sections and site scope', !!lean && JSON.stringify((lean!.params as { leanSections: string[] }).leanSections) === '["signup","cart","acct","checkout"]' && Array.isArray(lean!.allowSites), bodies.map((b) => [b.intent, b.diet, b.params]));
check('e2e: the read-only flow alone ran the normal way, on the diet, without site scope', bodies.some((b) => b.intent === 'suite-browse' && b.diet === 'lean' && b.allowSites === undefined));
check('e2e: 8 unattended approvals in a 4-section session did not cancel it (limit per section)', run.lean?.[0]?.state === 'done', run.lean);
const st = Object.fromEntries(run.flows.map((f) => [f.id, f.status]));
check('e2e: per-flow verdicts from the checks (cart fails, others pass)', st.signup === 'pass' && st.cart === 'fail' && st.acct === 'pass' && st.browse === 'pass', st);
const cart = run.flows.find((f) => f.id === 'cart')!;
check('e2e: cart url check ran in code on its own window', cart.attempts[0].checks.some((c) => /reached URL/.test(c.name) && c.ok && c.source === 'code'), cart.attempts[0].checks);
check('e2e: rows marked shared, in suite order', !!cart.shared?.startsWith('t_h3') && run.flows.map((f) => f.id).join(',') === 'signup,cart,acct,checkout,browse', run.flows.map((f) => [f.id, f.shared]));
const ck = run.flows.find((f) => f.id === 'checkout')!;
check('e2e: a section never reached runs again the normal way (retry allowed)', ck.status === 'pass' && !ck.shared && bodies.some((b) => b.intent === 'suite-checkout'), ck);
check('e2e: run totals count the shared session once', run.lean?.length === 1 && run.modelCalls === 30 * 3 && Math.abs(run.costUsd - 1.2) < 1e-9 && run.budget === 'lean', { calls: run.modelCalls, cost: run.costUsd });
check('e2e: spend line names calls, time and budget', /model calls/.test(spendLine(run)) && /budget lean \(1 shared session\)/.test(spendLine(run)), spendLine(run));
const md = fs.readFileSync(run.markdown!, 'utf8');
check('e2e: markdown lists the shared session', /Shared sessions \(budget lean\)/.test(md) && /shared/.test(md));
check('e2e: no vault value in reports', !md.includes('pw-h3-secret') && !fs.readFileSync(run.file!, 'utf8').includes('pw-h3-secret'));

// no retry: an unreached section is an error, never a pass; a need that failed in the session -> skipped
fs.writeFileSync(path.join(home, 'suites', 'shop.localhost.json'), JSON.stringify({
  version: 1, site: 'shop.localhost', startUrl: 'http://shop.localhost:8080/', account: 'fresh-local',
  flows: [
    { id: 'login', title: 'Log in', goal: 'log in', allowSite: true },
    { id: 'orders', title: 'Orders', goal: 'orders', allowSite: true, needs: ['login'] },
    { id: 'later', title: 'Later', goal: 'later', allowSite: true },
  ],
}));
bodies.length = 0;
play = (body) => body.diet === 'lean' && (body.params as { leanSections?: unknown })?.leanSections
  ? { state: 'cancelled', steps: [{ section: 'login', text: 'login broken', result: 'fail', note: '500' }, { section: 'orders', text: 'orders list', result: 'pass' }], urls: [[50, L('/login')], [150, L('/orders')]] }
  : { state: 'done', steps: [{ text: 'x', result: 'pass' }], urls: [[10, L('/')]] };
const runB = await runSuite('shop.localhost', { client: fake as never, log: (s) => logs.push(s), pollSeconds: 0, outcomeWaitMs: 0, retry: false });
const sb = Object.fromEntries(runB.flows.map((f) => [f.id, [f.status, f.note]]));
check('no retry: login fails, orders skipped (its need failed), later is an error (not reached)', sb.login[0] === 'fail' && sb.orders[0] === 'skipped' && /needs login/.test(String(sb.orders[1])) && sb.later[0] === 'error' && /not reached/.test(String(sb.later[1])), sb);
check('no retry: nothing ran a second time', bodies.length === 1, bodies.map((b) => b.intent));
check('no retry: exit is a failure', runB.exitCode !== 0);

// full budget: one task per flow, no diet
bodies.length = 0;
await runSuite('shop.localhost', { client: fake as never, log: () => {}, pollSeconds: 0, outcomeWaitMs: 0, budget: 'full' });
check('full budget: one task per flow and no diet', bodies.length === 3 && bodies.every((b) => b.diet === undefined && !(b.params as { leanSections?: unknown })?.leanSections), bodies.map((b) => [b.intent, b.diet]));

// settleFlow is exported (the one home for H2's hook)
check('settleFlow is the shared verdict function', typeof settleFlow === 'function');

fs.rmSync(home, { recursive: true, force: true });
fs.rmSync(out, { recursive: true, force: true });
console.log(fails ? `\n${fails} failed` : '\nall passed');
process.exit(fails ? 1 : 0);
