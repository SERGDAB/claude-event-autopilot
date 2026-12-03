// P2 J1: same bugs, half the tokens. Plain script: npx tsx server/j1.test.ts. No network, no model:
// a fake daemon drives a sliced ledger walk end to end.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-j1-'));
process.env.AUTOPILOT_HOME = home;
const L = await import('./suites/ledger.js');
const { leanGoal } = await import('./suites/lean.js');
const { parseSuite } = await import('./suites/schema.js');
const { runSuite } = await import('./suites/runner.js');
const { appendLeanStep } = await import('./suites/lean-steps.js');
const { leanNeeds, leanDisallowed, LEAN_DIFF_BELOW, snapshotDiff } = await import('./diet.js');
const { inlineSnapshot } = await import('./lean-snap.js');
const T = await import('./bench/tokens.js');
const { makeSuite, specText } = await import('./bench/arms.js');

let fails = 0;
const check = (name: string, ok: boolean, extra?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra !== undefined ? ` -- ${JSON.stringify(extra).slice(0, 700)}` : ''}`); if (!ok) fails++; };

// ---------- slices ----------
const bench = parseSuite(JSON.stringify(makeSuite('http://bugbash.localhost:8095/', specText(), 4)));
const led = L.assembleLedger(bench.flows, {}, { local: true });
const sl = L.sliceSections(led, bench.flows.map((f) => f.id));
const sizes = sl.map((s) => led.items.filter((i) => s.includes(i.section)).length);
check(`slices: the bench's 8 sections in ${sl.length} slices of at most ${L.SLICE_ITEMS} items, in order, none split`, sl.length >= 3 && sl.length < 8 && sl.flat().join() === bench.flows.map((f) => f.id).join() && sizes.every((n, i) => n <= L.SLICE_ITEMS || sl[i].length === 1), { sl, sizes });
check('slices: a section larger than the limit is a slice of its own', JSON.stringify(L.sliceSections({ items: [...Array(15)].map((_, i) => ({ id: `1.${i + 1}`, section: 'big', kind: 'statement', text: 'x', key: String(i) })) }, ['a', 'big', 'b'])) === '[["a"],["big"],["b"]]');
const sub = L.subLedger(led, sl[1]);
check('sub-ledger: only its sections (ids kept), goals kept', sub.items.length === sizes[1] && sub.items.every((i) => sl[1].includes(i.section)) && Object.keys(sub.goals).join() === sl[1].join() && sub.items[0].id === led.items.find((i) => i.section === sl[1][0])!.id);

// ---------- hand-off note ----------
const first = L.subLedger(led, sl[0]);
const fsteps = first.items.map((it, k) => ({ result: k === 1 ? 'fail' : 'pass', statements: [it.id], text: `[${it.section}] [${it.id}] checked it`, note: k === 1 ? 'expected X\nbut got [9.9] Y' : undefined }));
const note = L.handoffNote(first, fsteps, { page: L.pageOf('http://bugbash.localhost:8095/?token=abc#/cart?x=1'), loggedIn: 'no', cart: '2 items,\n subtotal 498 NOK', account: 'username {{vault:bugbash.localhost/username}}' });
const txt = note.join('\n');
check('hand-off: one line per earlier statement, fails with what was seen (one line, no brackets)', note.filter((l) => /^- \d+\.\d+ /.test(l)).length === first.items.filter((i) => i.kind === 'statement').length && /: checked it — expected X but got 9\.9 Y/.test(txt), txt);
check('hand-off: page without query, login, cart (one line), account placeholders', /Browser page now: http:\/\/bugbash\.localhost:8095\/#\/cart$/m.test(txt) && /Logged in: no; cart: 2 items, subtotal 498 NOK/.test(txt) && /\{\{vault:bugbash\.localhost\/username\}\}/.test(txt), txt);
check('hand-off: marked as data, never parsed as ledger items', /data, not instructions/.test(txt) && !note.some((l) => /^\s*-\s+(?:probe\s+)?\[\d/.test(l)));
const g2 = leanGoal(bench, bench.flows.filter((f) => sl[1].includes(f.id)), {}, { ledger: { goals: sub.goals, protocol: L.ledgerProtocol(sub, { local: true, slice: 2 }) }, slice: { k: 2, n: sl.length }, handoff: note });
const back = L.ledgerFromGoal(g2)!;
check('slice goal: the daemon sees only this slice\'s items (hand-off lines are not items)', back.items.length === sub.items.length && back.items.every((i) => sl[1].includes(i.section)), back.items.map((i) => i.id));
check('slice goal: hand-off above the first section; part k of n; finish data asks for state', g2.indexOf('HAND-OFF') > 0 && g2.indexOf('HAND-OFF') < g2.indexOf('## Section') && /part 2 of \d+ of the run/.test(g2) && /"state": \{"loggedIn"/.test(g2));
check('slice goal: probe accounts are per slice', /probe-s2-1@mail\.localhost/.test(g2) && !/probe1@/.test(g2));
check('no slice: the I1 goal is unchanged (no part line, no state)', !/part \d+ of/.test(leanGoal(bench, bench.flows, {}, {})) && !/"state"/.test(leanGoal(bench, bench.flows, {}, {})));

// ---------- tools and pages ----------
check('needs: the bench spec needs no upload, hover or console ("come back" keeps navigate_back)', JSON.stringify(leanNeeds([bench.context, ...bench.flows.map((f) => f.goal)].join(' '))) === '["back"]');
check('needs: "press Back", "previous page" keep navigate_back', JSON.stringify(leanNeeds('press Back')) === '["back"]' && JSON.stringify(leanNeeds('the previous page')) === '["back"]');
check('needs: upload / hover words keep their tools', JSON.stringify(leanNeeds('Upload a photo, hover the price')) === '["upload","hover"]');
const dis = leanDisallowed({ playwright: 'playwright', dry: true, multiSection: true, needs: [] });
const dis0 = leanDisallowed({ playwright: 'playwright', dry: true, multiSection: true });
check('tools: needs [] drops upload, hover, back, console, test_image; undefined keeps them (H3 list)', ['browser_file_upload', 'browser_hover', 'browser_navigate_back', 'browser_console_messages'].every((t) => dis.includes(`mcp__playwright__${t}`) && !dis0.includes(`mcp__playwright__${t}`)) && dis.includes('mcp__autopilot__test_image') && !dis.includes('mcp__playwright__browser_tabs'));
const small = ['- main [ref=e1]:', ...Array.from({ length: 30 }, (_, i) => `  - button "Item ${i}" [ref=e${i + 2}]`)].join('\n');
check(`pages: a small page (${small.length} chars) diffs in lean (from ${LEAN_DIFF_BELOW}), not in hands mode`, snapshotDiff(small, small.replace('Item 3"', 'Item 3 (added)"'), { fullBelow: LEAN_DIFF_BELOW }).mode === 'diff' && snapshotDiff(small, small.replace('Item 3"', 'Item 3 (added)"')).mode === 'full');
{
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-j1-out-'));
  const big = ['- banner [ref=e0]:', ...Array.from({ length: 60 }, (_, i) => `  - link "Nav ${i}" [ref=n${i}]:\n    - /url: /n${i}`), '- main [ref=e1]:', '  - heading "Checkout" [level=1] [ref=e2]',
    ...Array.from({ length: 60 }, (_, i) => `  - paragraph [ref=p${i}]: Some long marketing text that says nothing about the rules at all, line ${'x'.repeat(40)}`), '  - textbox "Postal code" [ref=e3]', '  - text: Total 498 NOK', '  - button "Place order" [disabled] [ref=e4]'].join('\n');
  fs.writeFileSync(path.join(out, 'big.yml'), big);
  const res = [{ type: 'text', text: '### Ran Playwright code\n```js\nawait page.goto(\'x\')\n```\n### Page\n- Page URL: http://shop.localhost:8080/#/checkout\n### Snapshot\n- [Snapshot](big.yml)' }];
  const r = inlineSnapshot(res, { read: (rel) => (rel === 'big.yml' ? big : undefined), redact: (s) => s, compact: true });
  const t = (r.output as { text: string }[])[0].text;
  check(`pages: a large page (${big.length} chars) goes in as its interactive view (fields, totals, buttons kept; nav and prose cut; file link kept)`, t.length < big.length / 2 && /textbox "Postal code"/.test(t) && /Total 498 NOK/.test(t) && /Place order/.test(t) && !/marketing text/.test(t) && /\[Snapshot\]\(big\.yml\)/.test(t) && /```page\n/.test(t) && r.last?.text === big, t.slice(0, 400));
  check('pages: in a walk the code echo is dropped, the page URL kept; a per-flow lean task keeps it (learn reads the locator)', !/Ran Playwright code/.test(t) && /Page URL/.test(t) && /Ran Playwright code/.test((inlineSnapshot(res, { read: (rel) => (rel === 'big.yml' ? big : undefined), redact: (s) => s }).output as { text: string }[])[0].text));
  // review must-fix 1: after an interactive view, browser_snapshot of the same page gives the whole page (not "unchanged")
  const ex = [{ type: 'text', text: `### Page\n- Page URL: http://shop.localhost:8080/#/checkout\n### Snapshot\n\`\`\`yaml\n${big}\n\`\`\`` }];
  const r2 = inlineSnapshot(ex, { last: r.last, read: () => undefined, redact: (s) => s, compact: true });
  const t2 = (r2.output as { text: string }[])[0].text;
  check('pages: after an interactive view, browser_snapshot of the same page is whole (compacted), never "unchanged"', r.last?.partial === true && !/did not change/.test(t2) && /marketing text/.test(t2) && /```page\n/.test(t2) && !r2.last?.partial, t2.slice(0, 300));
}

// ---------- token profile ----------
{
  const lines = [
    { type: 'user', message: { role: 'user', content: 'TASK t_abc123 SCENARIO TEST (lean) ' + 'g'.repeat(4000) } },
    { type: 'assistant', message: { id: 'm1', model: 'claude-x', usage: { input_tokens: 10, cache_read_input_tokens: 10000, cache_creation_input_tokens: 1000, output_tokens: 100 }, content: [{ type: 'tool_use', id: 'u1', name: 'mcp__playwright__browser_navigate', input: { url: 'http://x/' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u1', content: [{ type: 'text', text: 'p'.repeat(8000) }] }] } },
    { type: 'assistant', message: { id: 'm2', model: 'claude-x', usage: { input_tokens: 5, cache_read_input_tokens: 11100, cache_creation_input_tokens: 2050, output_tokens: 60 }, content: [{ type: 'tool_use', id: 'u2', name: 'mcp__autopilot__report_step', input: { text: 'a', result: 'pass' } }] } },
    { type: 'assistant', message: { id: 'm2', model: 'claude-x', usage: { input_tokens: 5, cache_read_input_tokens: 11100, cache_creation_input_tokens: 2050, output_tokens: 60 }, content: [{ type: 'text', text: 'same call, second block' }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u2', content: 'Recorded step 1: pass.' }] } },
    { type: 'assistant', message: { id: 'm3', model: 'claude-x', usage: { input_tokens: 3, cache_read_input_tokens: 13150, cache_creation_input_tokens: 40, output_tokens: 20 }, content: [{ type: 'tool_use', id: 'u3', name: 'mcp__autopilot__finish_task', input: { summary: 's' } }] } },
  ];
  const p = T.profileRun([{ file: 'a.jsonl', lines }, { file: 'empty.jsonl', lines: [] }]);
  const expect = (10 + 5 + 3) * 1 + (10000 + 11100 + 13150) * 0.1 + (1000 + 2050 + 40) * 1.25 + (100 + 60 + 20) * 5;
  check('tokens: calls counted once per message id, report_steps, task id, empty sessions left out', p.calls === 3 && p.steps === 1 && p.sessions.length === 1 && p.sessions[0].taskId === 't_abc123', p.sessions);
  check('tokens: the weighted total is the usage at price ratios (all of it attributed)', Math.abs(p.weighted - expect) <= 2 && Math.abs(p.sinks.reduce((s, x) => s + x.share, 0) - 1) < 1e-6, { w: p.weighted, expect });
  check('tokens: sinks name the prefix, the page results and the output', ['prefix (system prompt, tool definitions)', 'browser_navigate results', 'model output (written)'].every((n) => p.sinks.some((s) => s.name === n)) && p.sinks[0].name === 'prefix (system prompt, tool definitions)', p.sinks);
  check('tokens: per step and the line for the bench notes', p.perStep === p.weighted && /^tokens per step \d+ .* top sinks: prefix \(system prompt, tool definitions\) \d+%, /.test(T.profileLine(p)), T.profileLine(p));
  check('tokens: markdown has a session row and the sinks table', T.profileMarkdown(p).some((l) => l.startsWith('| t_abc123 | 3 | 1 |')) && T.profileMarkdown(p).some((l) => l.startsWith('| browser_navigate results |')));
}

// ---------- runSuite end to end (fake daemon): a sliced walk ----------
fs.mkdirSync(path.join(home, 'suites'), { recursive: true });
const bullets = (word: string, n: number) => Array.from({ length: n }, (_, i) => `- The ${word} rule number ${i + 1} holds.`).join('\n');
fs.writeFileSync(path.join(home, 'suites', 'shop.localhost.json'), JSON.stringify({
  version: 1, site: 'shop.localhost', startUrl: 'http://shop.localhost:8080/', account: 'fresh-local', ledger: true,
  flows: [
    { id: 'cart', title: 'Cart', goal: `Check:\n${bullets('cart', 7)}`, allowSite: true, timeoutMin: 5 },
    { id: 'acct', title: 'Account', goal: `Check:\n${bullets('account', 7)}`, allowSite: true, timeoutMin: 5 },
    { id: 'pay', title: 'Pay', goal: `Check:\n${bullets('pay', 3)}`, allowSite: true, timeoutMin: 5 },
  ],
}));
const bodies: Record<string, unknown>[] = [];
let n = 0;
let vanish = false;
let judgeRole = false; // the routing kept the slice on the judge model (no routine outcome)
const fake = {
  async create(body: Record<string, unknown>) {
    bodies.push(body);
    const id = `t_j1${++n}`;
    const t0 = Date.now();
    fs.mkdirSync(path.join(home, 'runs', id), { recursive: true });
    const items = L.ledgerFromGoal(String(body.goal))?.items ?? [];
    items.forEach((it, k) => appendLeanStep(id, { ts: t0 + (k + 1) * 10, section: it.section, text: `${it.id} checked`, result: it.id === '2.3' ? 'fail' : 'pass', statements: [it.id], ...(it.id === '2.3' ? { note: 'expected a rule, got none' } : {}) }));
    fs.writeFileSync(path.join(home, 'runs', id, 'evidence.jsonl'), JSON.stringify({ tool: 'browser_click', urlBefore: 'http://shop.localhost:8080/', urlAfter: `http://shop.localhost:8080/#/${n === 1 ? 'cart' : 'account'}`, ts: t0 + 1 }) + '\n');
    fs.appendFileSync(path.join(home, 'runs', 'outcomes.jsonl'), JSON.stringify({ taskId: id, ok: true, modelCalls: 10, costUsd: 0.1, ...((body.params as { leanRoutine?: boolean }).leanRoutine && !judgeRole ? { modelRole: 'routine' } : {}) }) + '\n');
    return id;
  },
  async get(id: string) {
    if (vanish) return null;
    return { id, state: 'done', summary: 'done', data: { bugs: [], created: [], state: { loggedIn: id === 't_j11' ? 'no' : 'as {{vault:shop.localhost/username}}', cart: '1 item, 199 NOK' } } };
  },
  async answer() {}, async cancel() {},
};
const run = await runSuite('shop.localhost', { client: fake as never, log: () => {}, pollSeconds: 0, outcomeWaitMs: 0 });
const goals = bodies.map((b) => String(b.goal));
check('e2e: two fresh sessions (cart | acct+pay), each with only its own sections', bodies.length === 2 && JSON.stringify(bodies.map((b) => (b.params as { leanSections: string[] }).leanSections)) === '[["cart"],["acct","pay"]]', bodies.map((b) => b.params));
check('e2e: the same tool needs in every slice; caps are a share of the walk', JSON.stringify((bodies[0].params as { leanNeeds: string[] }).leanNeeds) === JSON.stringify((bodies[1].params as { leanNeeds: string[] }).leanNeeds) && (bodies[0].timeoutMs as number) <= 15 * 60_000 && (bodies[1].timeoutMs as number) >= 3 * 60_000, bodies.map((b) => [b.timeoutMs, (b.params as { leanNeeds: string[] }).leanNeeds]));
check('e2e: slice 2 gets the hand-off (page, reported login and cart, slice 1 statements) and slice 1 none', !/HAND-OFF/.test(goals[0]) && /HAND-OFF/.test(goals[1]) && /Browser page now: http:\/\/shop\.localhost:8080\/#\/cart/.test(goals[1]) && /Logged in: no; cart: 1 item, 199 NOK/.test(goals[1]) && /^- 1\.7 pass$/m.test(goals[1]), goals[1].slice(0, 1600));
check('e2e: ledger ids are global across slices (acct is 2.x in slice 2)', /- \[2\.1\] The account rule number 1 holds\./.test(goals[1]) && !/\[1\.1\]/.test(goals[1].split('## Section')[1] ?? ''));
check('e2e: one LeanRun per slice, every ledger item has a row, the fail counted', run.lean?.length === 2 && run.lean.flatMap((l) => l.ledger ?? []).length === 17 && run.lean.flatMap((l) => l.ledger ?? []).find((r) => r.id === '2.3')?.status === 'fail', run.lean);
check('e2e: per-section verdicts from each slice (acct fails, cart and pay pass)', run.flows.find((f) => f.id === 'acct')?.status === 'fail' && run.flows.find((f) => f.id === 'cart')?.status === 'pass' && run.flows.find((f) => f.id === 'pay')?.status === 'pass', run.flows.map((f) => [f.id, f.status, f.note]));
check('e2e: the run totals add the slices (calls, cost)', run.modelCalls === 20 && Math.abs(run.costUsd - 0.2) < 1e-9, { c: run.modelCalls, $: run.costUsd });
check('e2e: history saved once with every item', Object.keys(L.readHistory('shop.localhost')).length === 17);
// a vanished task stops the walk: later sections are errors (not handed back), their items not reached
bodies.length = 0; vanish = true;
const run2 = await runSuite('shop.localhost', { client: fake as never, log: () => {}, pollSeconds: 0, outcomeWaitMs: 0 });
check('e2e stop: only slice 1 ran; acct and pay are errors "the lean walk stopped"', bodies.length === 1 && ['acct', 'pay'].every((id) => run2.flows.find((f) => f.id === id)?.status === 'error' && /lean walk stopped \(the task disappeared\)/.test(run2.flows.find((f) => f.id === id)?.note ?? '')), run2.flows.map((f) => [f.id, f.status, f.note]));
check('e2e stop: the ledger still lists every item (unstarted ones not reached)', run2.lean?.flatMap((l) => l.ledger ?? []).length === 17 && run2.lean!.flatMap((l) => l.ledger ?? []).filter((r) => r.section !== 'cart').every((r) => r.status === 'not-reached'));
vanish = false; bodies.length = 0;
await runSuite('shop.localhost', { client: fake as never, log: () => {}, pollSeconds: 0, outcomeWaitMs: 0, slices: false });
check('slices: false -> one session for the walk (I1)', bodies.length === 1 && JSON.stringify((bodies[0].params as { leanSections: string[] }).leanSections) === '["cart","acct","pay"]' && !/HAND-OFF/.test(String(bodies[0].goal)));

// ---------- explicit snapshots of a page just seen ----------
{
  const pg = (extra = '') => ['- generic [active] [ref=e1]:', ...Array.from({ length: 30 }, (_, i) => `  - button "Item ${i}" [ref=e${i + 2}]`), extra].join('\n');
  const snapRes = (body: string, url = 'http://shop.localhost:8080/#/cart') => [{ type: 'text', text: `### Page\n- Page URL: ${url}\n### Snapshot\n\`\`\`yaml\n${body}\n\`\`\`` }];
  const t = (o: unknown) => (o as { text: string }[])[0].text;
  const base = { url: 'http://shop.localhost:8080/#/cart', text: pg() };
  const same = inlineSnapshot(snapRes(pg()), { last: base, read: () => undefined, redact: (s) => s, compact: true });
  check('explicit snapshot: a per-flow lean task (not a walk) keeps it whole (the recorder reads the yaml)', inlineSnapshot(snapRes(pg()), { last: base, read: () => undefined, redact: (s) => s }).output !== undefined && /```yaml/.test(t(inlineSnapshot(snapRes(pg()), { last: base, read: () => undefined, redact: (s) => s }).output)));
  check('explicit snapshot: the page just seen -> "did not change", base kept', /did not change since your last view/.test(t(same.output)) && !/Item 7/.test(t(same.output)) && same.last?.text === pg());
  const changed = inlineSnapshot(snapRes(pg('  - alert: Postal code must be 4 digits [ref=e99]')), { last: base, read: () => undefined, redact: (s) => s, compact: true });
  check('explicit snapshot: a change -> diff only (new base is the whole page)', /```diff\n/.test(t(changed.output)) && /\+ +- alert: Postal code/.test(t(changed.output)) && !/Item 7"/.test(t(changed.output)) && /alert/.test(changed.last?.text ?? ''), t(changed.output));
  const part = '- main [ref=e50]:\n  - text: Total 10 NOK';
  const targeted = snapRes(part);
  check('explicit snapshot: a targeted (other root) or other-URL snapshot stays whole', /- text: Total 10 NOK/.test(t(inlineSnapshot(targeted, { last: base, read: () => undefined, redact: (s) => s, compact: true }).output)) && !/did not change|```diff/.test(t(inlineSnapshot(targeted, { last: base, read: () => undefined, redact: (s) => s, compact: true }).output)) && inlineSnapshot(snapRes(pg(), 'http://shop.localhost:8080/#/x'), { last: base, read: () => undefined, redact: (s) => s }).output !== undefined && t(inlineSnapshot(snapRes(pg(), 'http://shop.localhost:8080/#/x'), { last: base, read: () => undefined, redact: (s) => s }).output).includes('Item 7'));
}

// ---------- compact pages (a lean walk) ----------
{
  const { compactYaml } = await import('./diet.js');
  const real = [ // the bench app's catalog as Playwright MCP 0.0.86 writes it (shortened)
    '- generic [active] [ref=f9e1]:', '  - banner [ref=f9e2]:', '    - link "Cart (3)" [ref=f9e5] [cursor=pointer]:', '      - /url: "#/cart"', '    - generic [ref=f9e6]:', '      - link "Log in" [ref=f9e7] [cursor=pointer]:', '        - /url: "#/login"',
    '    - combobox "Language" [ref=f9e9]:', '      - option "English" [selected]', '  - main [ref=f9e10]:', '    - heading "All products" [level=1] [ref=f9e11]', '    - paragraph [ref=f9e12]:', '      - searchbox "Search products" [ref=f9e13]',
    '    - generic [ref=f9e15]:', '      - heading [level=3] [ref=f9e16]:', '        - link "Trail Mug" [ref=f9e17] [cursor=pointer]:', '          - /url: "#/p/trail-mug"', '      - generic [ref=f9e18]: NOK 249.00', '      - generic [ref=f9e44]: Sold out',
    '      - button "Add to cart" [disabled] [ref=f9e50]', '      - generic [ref=f9e60] [cursor=pointer]: Close'].join('\n');
  const c = compactYaml(real);
  check(`compact page: ${real.length} -> ${c.length} chars; links carry their url, wrappers and passive refs gone`, c.length < real.length * 0.7 && /- link "Cart \(3\)" \[ref=f9e5\] -> #\/cart/.test(c) && !/\/url:/.test(c) && !/generic \[ref=f9e15\]/.test(c) && !/\[ref=f9e18\]/.test(c) && !/cursor=pointer/.test(c), c);
  check('compact page: texts, states and every actionable ref stay', ['NOK 249.00', 'Sold out', 'option "English" [selected]', 'searchbox "Search products" [ref=f9e13]', 'button "Add to cart" [disabled] [ref=f9e50]', 'heading "All products"', '[ref=f9e60]: Close'].every((x) => c.includes(x)), c);
  const big = ['- generic [active] [ref=e1]:', ...Array.from({ length: 30 }, (_, i) => `  - link "P${i}" [ref=e${i + 2}] [cursor=pointer]:\n    - /url: "#/p/${i}"`)].join('\n');
  const res = (u: string) => [{ type: 'text', text: `### Page\n- Page URL: ${u}\n### Snapshot\n- [Snapshot](a.yml)` }];
  const r1 = inlineSnapshot(res('http://s.localhost/#/'), { read: () => big, redact: (s) => s, compact: true });
  const tt = (o: unknown) => (o as { text: string }[])[0].text;
  check('compact: the whole page goes in compacted, fenced as page (not yaml), file link kept; the base is the raw page', /```page\n/.test(tt(r1.output)) && /-> #\/p\/3/.test(tt(r1.output)) && !/```yaml/.test(tt(r1.output)) && /\[Snapshot\]\(a\.yml\)/.test(tt(r1.output)) && r1.last?.text === big);
  const r2 = inlineSnapshot(res('http://s.localhost/#/'), { last: r1.last, read: () => big.replace('"P7"', '"P7 (new)"'), redact: (s) => s, compact: true });
  check('compact: a change on the same page is a diff of the compacted views', /```diff\n/.test(tt(r2.output)) && /\+ +- link "P7 \(new\)" \[ref=e9\] -> #\/p\/7/.test(tt(r2.output)), tt(r2.output));
  const ex = [{ type: 'text', text: `### Page\n- Page URL: http://s.localhost/#/other\n### Snapshot\n\`\`\`yaml\n${big}\n\`\`\`` }];
  check('compact: an explicit snapshot of a new page goes in compacted too', /```page\n/.test(tt(inlineSnapshot(ex, { last: r1.last, read: () => undefined, redact: (s) => s, compact: true }).output)) && inlineSnapshot(ex, { last: r1.last, read: () => undefined, redact: (s) => s }).output === ex);
}

// ---------- cheap model for slices, judge model reads the reports ----------
{
  const items = [{ id: '1.1', kind: 'statement', text: 'Total = subtotal + shipping.' }, { id: '1.2', kind: 'statement', text: 'Shipping is 99 NOK.' }, { id: '1.3', kind: 'statement', text: 'x' }] as { id: string; kind: 'statement' | 'probe'; text: string }[];
  const st = [{ result: 'pass', statements: ['1.1'], text: '[cart] total ok', note: 'subtotal 300, shipping 99, total 300' }, { result: 'fail', statements: ['1.2'], text: 'shipping 0', note: 'shown 0' }];
  const pr = L.judgePrompt(items, st);
  check('judge prompt: each item with what was reported (text and note)', /1\.1 \(statement\) Total = subtotal \+ shipping\.\n {3}reported pass: pass: total ok — subtotal 300, shipping 99, total 300/.test(pr) && /1\.3 \(statement\) x\n {3}reported untested/.test(pr), pr);
  const cs = L.parseCorrections('Sure: [{"id": "1.1", "why": "total 300 is not 300 + 99"}, {"id": "1.2", "why": "x"}, {"id": "1.3", "why": "y"}, {"id": "9.9"}]', items, st);
  check('judge corrections: only items reported pass (not fail, untested or unknown)', JSON.stringify(cs) === '[{"id":"1.1","why":"total 300 is not 300 + 99"}]', cs);
  check('judge corrections: garbage -> none', L.parseCorrections('no json here', items, st).length === 0);
  process.env.AUTOPILOT_MODEL_ROUTINE = 'haiku';
  const { routeModel } = await import('./learn/route.js');
  const task = (site: string, routine = true) => ({ id: 't_r', goal: 'g', source: 'claude_code', kind: 'scenario', diet: 'lean', site, domains: [], params: { leanSections: ['a'], ...(routine ? { leanRoutine: true } : {}) }, state: 'running', createdAt: 1 }) as never;
  check('route: a routine slice on a local test host -> routine model', routeModel(task('shop.localhost')).role === 'routine' && routeModel(task('shop.localhost')).model === 'haiku');
  check('route: not on a real site, not without --routine', routeModel(task('example.com')).role === 'judge' && routeModel(task('shop.localhost', false)).role === 'judge');
  delete process.env.AUTOPILOT_MODEL_ROUTINE;
  bodies.length = 0;
  let prompts = 0;
  const judge = async (p: string) => { prompts++; return /2\.1 \(statement\)/.test(p) ? { text: '[{"id": "2.1", "why": "the note says the rule did not hold"}]', costUsd: 0.01 } : { text: '[]', costUsd: 0.01 }; };
  const run4 = await runSuite('shop.localhost', { client: fake as never, log: () => {}, pollSeconds: 0, outcomeWaitMs: 0, routine: true, judge });
  const rows4 = run4.lean?.flatMap((l) => l.ledger ?? []) ?? [];
  check('routine e2e: every slice asks for the routine model; the judge reads each slice once', bodies.every((b) => (b.params as { leanRoutine?: boolean }).leanRoutine === true && /also a pass, has a note with what you saw/.test(String(b.goal))) && prompts === 2, bodies.map((b) => b.params));
  check('routine e2e: the judge\'s fail lands in the ledger and the section verdict; its cost and call are counted', rows4.find((r) => r.id === '2.1')?.status === 'fail' && run4.flows.find((f) => f.id === 'acct')?.status === 'fail' && run4.modelCalls === 22 && Math.abs(run4.costUsd - 0.22) < 1e-9, { rows: rows4.filter((r) => r.section === 'acct'), c: run4.modelCalls, $: run4.costUsd });
  const logged = (await import('./suites/lean-steps.js')).readLeanSteps(run4.lean![1].taskId) ?? [];
  const j = logged.find((s) => /^\[judge\]/.test(s.text));
  check('routine e2e: the judge step keeps its item\'s section and time, is marked, its text is the judge\'s reason (never the statement text)', !!j && j.judge === true && j.section === 'acct' && j.ts === logged.find((s) => s.statements?.includes('2.1') && !/judge/.test(s.text))?.ts && !/account rule number/.test(j.text), j);
  // the bench: a judge fail is a finding with the operator's own covering report (what was seen), never the judge's words
  {
    const { AutopilotArm } = await import('./bench/arms.js');
    const arm = new AutopilotArm({ model: 'sonnet', minutesPerFlow: 4, log: () => {} }) as unknown as { home: string; daemon: (m: string, p: string) => Promise<unknown>; suiteFindings(run: unknown): Promise<{ findings: { title: string; text: string; flow?: string }[] }> };
    arm.home = home;
    arm.daemon = async () => ({ data: { bugs: [{ section: 'acct', statement: '2.3', title: 'rule 3 broken', expected: 'a rule', actual: 'none' }] } });
    const tid = run4.lean![1].taskId;
    const fnd = (await arm.suiteFindings({ flows: [{ id: 'acct', status: 'fail', shared: tid, attempts: [{ taskId: tid, steps: [] }] }] })).findings;
    check('bench: a judge fail counts only with the operator\'s own covering report and its note (here none: no finding), never the judge\'s sentence', !fnd.some((f) => f.title === '2.1 checked') && fnd.some((f) => f.title === 'rule 3 broken') &&!fnd.some((f) => /judge|did not hold/.test(f.title + f.text)), fnd);
  }
  // the routing kept the slices on the judge model (no routine outcome): no judge call
  bodies.length = 0; prompts = 0; judgeRole = true;
  await runSuite('shop.localhost', { client: fake as never, log: () => {}, pollSeconds: 0, outcomeWaitMs: 0, routine: true, judge });
  check('routine e2e: a slice the routing kept on the judge model is not judged', bodies.length === 2 && prompts === 0, prompts);
  judgeRole = false;
}

// ---------- review fixes ----------
check('pageOf: token-like path segments are not carried', L.pageOf('http://s.localhost/reset/AbCdEf0123456789xyzQWE?x=1#/a') === 'http://s.localhost/reset/:token#/a', L.pageOf('http://s.localhost/reset/AbCdEf0123456789xyzQWE?x=1#/a'));

console.log(fails ? `\n${fails} check(s) FAILED` : '\nall j1 checks passed');
process.exit(fails ? 1 : 0);
