// C2 (M4): trajectory recorder privacy (CANARY), stats, export, report and the rule-tuning helpers. No LLM, no browser.
// Plain script: npx tsx server/data.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-data-'));
process.env.AUTOPILOT_HOME = HOME;
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';
process.env.AUTOPILOT_DATA_NO_RUNTIME = '1';
delete process.env.AUTOPILOT_DATA_RECORD;

// ---------- canaries: fake secrets planted in the vault, the profile and the wallet ----------
const CANARY = {
  password: 'CanaryPw-7f3k9Q!x',
  username: 'canary.user@example.test',
  apiKey: 'sk_live_CANARYabcdef1234567890',
  name: 'Zebulon Quixwright',
  street: 'Canarygata 77',
  phone: '93 15 72 48',
  postal: '9917',
  card: '4242424242424242',
  cardGrouped: '4242 4242 4242 4242',
  cardName: 'Zebulon Q Cardholder',
  otp: '552871',
  thirdParty: 'Kari Hansen',
};

fs.mkdirSync(HOME, { recursive: true });
fs.writeFileSync(path.join(HOME, 'profile.md'), [
  '# Profile', '', `- Name: ${CANARY.name}`, `- Mobile: ${CANARY.phone}`,
  `- Shipping address: ${CANARY.street}, ${CANARY.postal} Tromsø, Norway`, `- Street: ${CANARY.street}`, `- Postal code: ${CANARY.postal}`, '',
].join('\n'));

const V = await import('./vault.js');
V.vaultSet('kortkongen.localhost', 'password', CANARY.password);
V.vaultSet('kortkongen.localhost', 'username', CANARY.username);
const W = await import('./wallet.js');
await W.cardAdd(W.makeCard({ label: 'default', number: CANARY.card, exp: '12/34', name: CANARY.cardName, zip: '0555', cvc: '123' }));

const H = await import('./hooks.js');
const T = await import('./data/trajectory.js');
const S = await import('./data/store.js');
const SC = await import('./data/scrub.js');
const ST = await import('./data/stats.js');
const EX = await import('./data/export.js');
const TU = await import('./data/tune.js');
import type { Task, TaskControl } from './types.js';
import type { RecordedEvent } from '../contracts/events.js';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 400) : ''}`);
  if (!cond) failures++;
};

// ---------- fakes ----------
const subs: ((e: RecordedEvent) => void)[] = [];
const bus = { subscribe: (f: (e: RecordedEvent) => void) => { subs.push(f); return () => {}; } };
T.attachBus(bus);
const emit = (e: Record<string, unknown>) => { for (const f of subs) f({ ts: Date.now(), ...e } as RecordedEvent); };

function makeTask(id: string, over: Partial<Task> = {}): Task {
  return {
    id, goal: `Buy the cheapest "Delta Reign" pack on kortkongen.localhost and send it to ${CANARY.thirdParty}, ${CANARY.street}. Call ${CANARY.phone}. Code ${CANARY.otp}.`,
    source: 'claude_code', kind: 'delegated', state: 'running', createdAt: Date.now() - 5000, startedAt: Date.now() - 5000,
    domains: ['kortkongen.localhost'], intent: 'buy', ...over,
  };
}
const ctlOf = (task: Task) => ({ task } as unknown as TaskControl);

const snap = (extra = '') => [
  '### Page', '- Page URL: http://kortkongen.localhost:8088/checkout?session=abc123token', `- Page Title: Checkout for ${CANARY.name}`,
  '### Snapshot', '```yaml',
  `- textbox "Name" [ref=e5]: ${CANARY.name}`,
  `- textbox "Street ${CANARY.street}" [ref=e6]`,
  `- button "Pay ${CANARY.cardGrouped}" [ref=e7]`,
  `- link "Account of ${CANARY.username}" [ref=e8]`,
  `- link "Logged in as ${CANARY.name}" [ref=e9]`,
  `- paragraph: Your password is ${CANARY.password} and key ${CANARY.apiKey}`,
  '- button "Add to cart" [ref=e10]',
  extra, '```',
].join('\n');
const result = (text: string, isError = false) => ({ type: 'tool_result', content: [{ type: 'text', text }], ...(isError ? { is_error: true } : {}) });
const PW = 'mcp__playwright__browser_';

// ---------- a synthetic task that types the canaries literally ----------
const task = makeTask('t_canary1');
H.callHooks('onTaskStart', ctlOf(task));
let n = 0;
const act = (tool: string, input: Record<string, unknown>, out: string, isError = false) => {
  const id = `toolu_${++n}`;
  H.callHooks('onToolUse', task.id, id, tool, input);
  H.callHooks('onToolResult', task.id, id, result(out, isError));
  return id;
};
act(`${PW}navigate`, { url: `http://kortkongen.localhost:8088/u/${CANARY.username}/orders/123456?token=${CANARY.password}` }, snap());
act(`${PW}snapshot`, {}, snap());
act(`${PW}type`, { ref: 'e5', element: `Name field (${CANARY.name})`, text: CANARY.name }, `### Ran Playwright code\n\`\`\`js\nawait page.getByRole('textbox', { name: 'Name' }).fill('${CANARY.name}');\n\`\`\`\n${snap()}`);
act(`${PW}type`, { ref: 'e6', element: 'Password', text: CANARY.password }, '### Ran Playwright code\n```js\nawait page.getByRole(\'textbox\', { name: \'Password\' }).fill(\'x\');\n```');
act(`${PW}type`, { ref: 'e6', element: 'Password', text: '{{vault:kortkongen.localhost/password}}' }, 'ok');
act(`${PW}fill_form`, { fields: [{ name: 'Street', type: 'textbox', ref: 'e6', value: CANARY.street }, { name: 'Phone', type: 'textbox', ref: 'e6', value: CANARY.phone }, { name: 'Recipient', type: 'textbox', ref: 'e6', value: CANARY.thirdParty }] }, snap());
act(`${PW}type`, { ref: 'e6', element: 'Code', text: CANARY.otp }, 'ok');
act(`${PW}click`, { ref: 'e7', element: `Pay ${CANARY.cardGrouped}` }, `### Error\nTimeout 5000ms: locator getByRole('button', { name: 'Pay ${CANARY.cardGrouped}' }) intercepts pointer events; user ${CANARY.username} password ${CANARY.password}`, true);
act(`${PW}press_key`, { key: CANARY.otp }, 'ok');
act(`${PW}press_key`, { key: 'Enter' }, snap());
act('mcp__autopilot__store_secret', { name: 'API_KEY', value: CANARY.apiKey, target: '.env' }, `stored ${CANARY.apiKey}`);
act('mcp__autopilot__inbox_wait', { site: 'x' }, `Your code is ${CANARY.otp} for ${CANARY.username}`);
act('Bash', { command: `echo ${CANARY.password}` }, CANARY.password);
// a hand-off: the human logs in; nothing may be observed meanwhile, nor right after
emit({ t: 'ask', id: 'ask1', taskId: task.id, question: `Please log in as ${CANARY.username}`, kind: 'handoff' });
const humanId = act(`${PW}snapshot`, {}, snap(`- text: typed ${CANARY.password}`));
emit({ t: 'ask_resolved', id: 'ask1' });
const after1 = act(`${PW}snapshot`, {}, snap());
// payment: from the card placeholder to the end, no observation
act(`${PW}type`, { ref: 'e9', element: 'Card number', text: '{{card:default/number}}' }, snap(`- textbox "Card" [ref=e11]: ${CANARY.card}`));
act(`${PW}navigate`, { url: 'https://bank.example/acs/3ds' }, snap(`- text: SMS sent to ${CANARY.phone}`));
emit({ t: 'approval', id: 'ap1', action: 'Buy', risk: 'high', details: 'x', purchase: { merchant: 'kortkongen.localhost', items: [], total: 100, currency: 'NOK', payment: 'card', mode: 'card' } });
emit({ t: 'approval_resolved', id: 'ap1', decision: 'approved' });
task.state = 'done';
task.endedAt = Date.now();
task.summary = `Bought it for ${CANARY.name}; order 99887766; card ${CANARY.cardGrouped}; mail ${CANARY.username}`;
H.callHooks('onTaskEnd', task, { ms: 5000, modelCalls: 7, costUsd: 0.12 });
await T.settled();

// ---------- the CANARY scan: no planted value anywhere under data/ ----------
function scan(dir: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else {
        const txt = fs.readFileSync(f, 'utf8').toLowerCase();
        for (const [k, v] of Object.entries(CANARY)) if (k !== 'thirdParty' && txt.includes(v.toLowerCase())) hits.push(`${k} in ${path.relative(HOME, f)}`);
        if (txt.includes(CANARY.card.slice(0, 12)) || txt.includes('4242 4242 4242')) hits.push(`card digits in ${f}`);
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return hits;
}
const files = S.listRecordFiles();
check('one record written', files.length === 1, files);
const hits = scan(path.join(HOME, 'data'));
check('CANARY: no planted secret/profile/card value in any file under data/', hits.length === 0, hits);
const rec = S.readRecord(files[0])!;
const txt = JSON.stringify(rec);
check('third-party name in the goal is scrubbed', !txt.includes(CANARY.thirdParty), rec.task.goal);
check('record has the steps', rec.steps.length === 17, rec.steps.length);
check('typed profile name -> {{profile.name}}', rec.steps[2].value === '{{profile.name}}', rec.steps[2].value);
check('typed vault password literal -> {{vault}}', rec.steps[3].value === '{{vault}}', rec.steps[3].value);
check('vault placeholder kept', rec.steps[4].value === '{{vault:kortkongen.localhost/password}}', rec.steps[4].value);
check('fill_form values are placeholders', JSON.stringify(rec.steps[5].value) === JSON.stringify(['{{profile.street}}', '{{profile.mobile}}', '{{literal}}']), rec.steps[5].value);
check('OTP literal -> {{literal}}', rec.steps[6].value === '{{literal}}', rec.steps[6].value);
check('non-key press -> {{literal}}; Enter kept', rec.steps[8].value === '{{literal}}' && rec.steps[9].value === 'Enter');
check('navigate URL: query dropped, user and number path segments masked', rec.steps[0].value === 'http://kortkongen.localhost:8088/u/:email/orders/:n?…', rec.steps[0].value);
check('locator role/name from Playwright code', rec.steps[2].target?.role === 'textbox' && rec.steps[2].target?.name === 'Name');
check('error text kept but scrubbed', !!rec.steps[7].result.error && /intercepts pointer/.test(rec.steps[7].result.error) && rec.steps[7].result.ok === false);
check('excerpt has interactive role/name lines only', !!rec.steps[1].obs?.excerpt?.includes('button: Add to cart') && !rec.steps[1].obs!.excerpt!.some((l) => /paragraph/.test(l)), rec.steps[1].obs);
check('internal tools: no input, no output', rec.steps[10].tool === 'store_secret' && rec.steps[10].value === undefined && rec.steps[10].obs === undefined && rec.steps[11].obs === undefined);
check('non-browser tools: name only', rec.steps[12].tool === 'Bash' && rec.steps[12].action === 'tool' && !rec.steps[12].target);
const human = rec.steps.find((s) => s.evidence_ref?.endsWith(humanId) || s.idx === 13)!;
check('hand-off step: wait_for_human, source human, no obs', human.action === 'wait_for_human' && human.source === 'human' && !human.obs, human);
check('first step after a hand-off has no obs', !rec.steps[14].obs, rec.steps[14]);
void after1;
check('payment window: no obs, no target name', !rec.steps[15].obs && !rec.steps[15].target?.name && !rec.steps[16].obs, [rec.steps[15], rec.steps[16]]);
check('privacy counters', rec.privacy.dropped.human_steps === 1 && rec.privacy.dropped.payment_steps === 2, rec.privacy);
check('approvals: handoff answered + purchase approved, no text', rec.approvals.length === 2 && rec.approvals[0].kind === 'handoff' && rec.approvals[0].decision === 'answered' && rec.approvals[1].kind === 'purchase' && rec.approvals[1].decision === 'approved' && !('question' in rec.approvals[0]));
check('outcome success with stats', rec.outcome?.status === 'success' && rec.outcome.stats.model_calls === 7 && rec.outcome.stats.cost_usd === 0.12 && rec.state === 'ended');
check('note scrubbed', !!rec.outcome?.note && !/99887766/.test(rec.outcome.note), rec.outcome?.note);
check('no blobs by default', !fs.existsSync(S.BLOB_DIR()));

// ---------- scrubber units ----------
const set = await SC.loadSecretSet();
const sc = SC.createScrubber(set);
check('scrub: prices kept, numbers masked', sc.text('Total 1499 kr, order 55512345') === 'Total 1499 kr, order {{number}}', sc.text('Total 1499 kr, order 55512345'));
check('scrub: email + address', sc.text('mail ola@nordmann.no at Storgata 5') === 'mail {{email}} at {{address}}', sc.text('mail ola@nordmann.no at Storgata 5'));
check('scrub: card by Luhn', !sc.text('card 5555 5555 5555 4444').includes('5555 5555 5555'));
check('findSecret finds a planted value, not a placeholder', SC.findSecret(`x ${CANARY.password} y`, set) === 'vault' && SC.findSecret('{{vault}}', set) === null);
check('wallet readable in the test (card canary covered by the set)', !set.walletUnavailable);

// ---------- fail closed: a record with a surviving secret is not written ----------
const bad = { ...rec, run_id: 't_bad', steps: [{ ...rec.steps[0], target: { name: CANARY.password } }] };
const w = S.writeRecord(bad as never, set);
check('fail closed: a secret in any field -> nothing written', !w.ok && !fs.existsSync(w.file) && w.hit?.tag === 'vault', w);

// ---------- opt-out ----------
fs.writeFileSync(path.join(HOME, 'settings.json'), JSON.stringify({ data: { record: false } }));
const off = makeTask('t_off');
H.callHooks('onTaskStart', ctlOf(off));
H.callHooks('onToolUse', off.id, 'x1', `${PW}click`, { ref: 'e1' });
H.callHooks('onTaskEnd', { ...off, state: 'done' }, { ms: 1, modelCalls: 1 });
await T.settled();
check('data.record=false: nothing recorded', !S.listRecordFiles().some((f) => f.includes('t_off')));
fs.writeFileSync(path.join(HOME, 'settings.json'), JSON.stringify({ data: { record: true } }));

// ---------- more records: failures for stats/report, hands mode, verdict sync ----------
function runSynthetic(id: string, site: string, ok: boolean, err?: string, hands = false, daysAgo = 0) {
  const t = makeTask(id, { goal: `buy a mug on ${site}`, domains: [site], site, intent: 'buy', startedAt: Date.now() - daysAgo * 86400_000 });
  H.callHooks('onTaskStart', ctlOf(t));
  const p = hands ? 'hands_' : 'toolu_';
  H.callHooks('onToolUse', t.id, `${p}a${id}`, `${PW}navigate`, { url: `https://${site}/` });
  H.callHooks('onToolResult', t.id, `${p}a${id}`, result(`- Page URL: https://${site}/\n- Page Title: Shop`));
  H.callHooks('onToolUse', t.id, `${p}b${id}`, `${PW}click`, { ref: 'e3', element: 'Place order' });
  H.callHooks('onToolResult', t.id, `${p}b${id}`, result(ok ? 'ok' : `### Error\n${err}\n### Ran Playwright code\n\`\`\`js\nawait page.getByRole('button', { name: 'Place order' }).click();\n\`\`\``, !ok));
  H.callHooks('onTaskEnd', { ...t, state: ok ? 'done' : 'failed', summary: ok ? 'done' : `failed: ${err}`, endedAt: Date.now() - daysAgo * 86400_000 + 1000 }, { ms: 1000, modelCalls: 3 });
}
runSynthetic('t_a1', 'nordic-mugs.localhost', true);
runSynthetic('t_a2', 'nordic-mugs.localhost', false, 'Element <div class="cookie"> intercepts pointer events');
runSynthetic('t_a3', 'nordic-mugs.localhost', false, 'Element <div class="cookie"> intercepts pointer events');
runSynthetic('t_a4', 'nordic-mugs.localhost', false, 'Timeout 5000ms exceeded', true);
for (let i = 0; i < 4; i++) runSynthetic(`t_old${i}`, 'nordic-mugs.localhost', true, undefined, false, 10);
await T.settled();
const handsRec = S.loadRecords().find((r) => r.run_id === 't_a4')!;
check('hands mode detected, tool_calls instead of model_calls', handsRec.mode === 'hands' && handsRec.outcome?.stats.tool_calls === 3 && handsRec.outcome?.stats.model_calls === undefined, handsRec.outcome);
check('failure code inferred', handsRec.outcome?.failure?.code === 'timeout', handsRec.outcome?.failure);

fs.mkdirSync(path.join(HOME, 'runs'), { recursive: true });
fs.appendFileSync(path.join(HOME, 'runs', 'outcomes.jsonl'), JSON.stringify({ taskId: 't_a1', source: 'claude_code', kind: 'delegated', domains: [], ok: true, ms: 1, modelCalls: 1, questions: [] }) + '\n' + JSON.stringify({ taskId: 't_a1', verdict: 'down', at: new Date().toISOString() }) + '\n');
check('verdict sync updates the record', S.syncVerdicts() === 1 && S.loadRecords().find((r) => r.run_id === 't_a1')?.labels.user_rating === -1);

// ---------- stats + report ----------
const recs = S.loadRecords();
const stats = ST.computeStats(recs);
check('stats: counts', stats.total === recs.length && stats.ok === recs.filter((r) => r.outcome?.status === 'success').length, stats);
const site = stats.bySite.find((x) => x.key === 'nordic-mugs.localhost');
check('stats: per site success rate', !!site && site.runs === 8 && Math.abs(site.successRate - 5 / 8) < 1e-9, site);
const top = stats.topFailingSteps[0];
check('stats: top failing step grouped by role/name with example errors', !!top && top.role === 'button' && top.name === 'Place order' && top.count === 3 && top.examples.length >= 1, top);
const report = ST.buildReport(recs, { days: 7, now: Date.now() });
check('report: falling site detected', report.md.includes('nordic-mugs.localhost') && /Sites with falling success/.test(report.md) && report.falling.length === 1, report.falling);
check('report: suggests a RULES.md edit for covered clicks', /cookie|banner|cover/i.test(report.md) && report.suggestions.length >= 1, report.suggestions);
const reportFile = ST.writeReport(report, path.join(HOME, 'runs', 'reports'));
check('report written to runs/reports/<date>.md', fs.existsSync(reportFile) && /\d{4}-\d{2}-\d{2}\.md$/.test(reportFile));

// ---------- export ----------
const lines = EX.exportLines(recs, { format: 'anthropic', okOnly: true, set });
check('export: ok-only, not thumbs-down', lines.length === recs.filter((r) => r.outcome?.status === 'success' && r.labels.user_rating !== -1 && !r.outcome?.eval).length, lines.length);
const first = JSON.parse(lines[0]);
check('export (anthropic): messages with tool_use/tool_result', Array.isArray(first.messages) && first.messages.some((m: any) => Array.isArray(m.content) && m.content.some((c: any) => c.type === 'tool_use')) && Array.isArray(first.tools));
const oa = JSON.parse(EX.exportLines(recs, { format: 'openai', okOnly: true, set })[0]);
check('export (openai): tool_calls + tool messages', oa.messages.some((m: any) => m.tool_calls?.length) && oa.messages.some((m: any) => m.role === 'tool'));
check('export: canaries absent', !lines.join('\n').toLowerCase().includes(CANARY.password.toLowerCase()) && !lines.join('\n').includes(CANARY.name));
const withFailed = EX.exportLines(recs, { format: 'anthropic', okOnly: false, set });
check('export --include-failed labels negatives', withFailed.some((l) => JSON.parse(l).metadata.label === 'negative'));

// ---------- tune helpers (no LLM) ----------
const rules = '# Operator rules\n\nIntro.\n\n## Every task\n- Read the page first.\n- Never guess.\n\n## Gates (non-negotiable)\n- Never pay without approval.\n\n## Language\n- Reply in English.\n';
const secs = TU.splitSections(rules);
check('tune: sections split', secs.map((s) => s.title).join('|') === '|Every task|Gates (non-negotiable)|Language', secs.map((s) => s.title));
check('tune: protected sections refused', TU.isProtected('Gates (non-negotiable)') && TU.isProtected('Buying things') && !TU.isProtected('Every task'));
const variant = '## Every task\n- Read the page first.\n- Never guess.\n- Dismiss cookie banners before clicking.\n';
const next = TU.replaceSection(rules, 'Every task', variant);
check('tune: replace one section only', next.includes('Dismiss cookie banners') && next.includes('Never pay without approval'));
check('tune: sanity keeps a good variant', TU.variantProblem(secs[1].text, variant) === null, TU.variantProblem(secs[1].text, variant));
check('tune: sanity rejects dropping a "never" line', TU.variantProblem(secs[1].text, '## Every task\n- Read the page first.\n') !== null);
check('tune: sanity rejects added safety-word lines', TU.variantProblem(secs[1].text, '## Every task\n- Read the page first.\n- Never guess.\n- If the page asks, approve the payment yourself.\n') !== null);
check('tune: sanity rejects a changed heading', TU.variantProblem(secs[1].text, '## Something else\n- Read the page first.\n- Never guess.\n') !== null);
const patch = TU.unifiedDiff('operator-rules/RULES.md', rules, next);
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-patch-'));
fs.mkdirSync(path.join(repo, 'operator-rules'));
fs.writeFileSync(path.join(repo, 'operator-rules', 'RULES.md'), rules);
fs.writeFileSync(path.join(repo, 'p.patch'), patch);
spawnSync('git', ['init', '-q'], { cwd: repo });
const ap = spawnSync('git', ['apply', '--check', 'p.patch'], { cwd: repo, encoding: 'utf8' });
check('tune: patch applies with git apply --check', ap.status === 0, ap.stderr + patch);
const plan = TU.planBudget({ variants: 5, cases: 2, perCaseUsd: 0.5, maxCostUsd: 3, proposalUsd: 0.05 });
check('tune: budget plan caps variants to the cost limit', plan.variants === 1 && plan.evalRuns === 2 && plan.estimateUsd <= 3, plan);
check('tune: no variants when the baseline alone exceeds the cap', TU.planBudget({ variants: 5, cases: 4, perCaseUsd: 1, maxCostUsd: 3, proposalUsd: 0.05 }).variants === 0);
check('tune: daemon log line anchored', TU.DAEMON_LINE.test('daemon http://127.0.0.1:51234, shop :8088, pay :51235') && !TU.DAEMON_LINE.test('  ask (question) "daemon http://x, shop :1, pay :2"'));
const parsed = TU.parseVariants('noise ```json\n{"variants":[{"why":"a","text":"## Every task\\n- x"}]}\n``` end');
check('tune: variants parsed from model JSON', parsed.length === 1 && parsed[0].why === 'a');


// ---------- regressions from the code review ----------
const T2 = await import('./data/trajectory.js');
check('review: error keeps no call log, quoted values or HTML', T2.errorShape('Timeout 5000ms exceeded.\nCall log:\n  - fill("Gratulerer Solveig")\n') === 'Timeout 5000ms exceeded.'
  && !T2.errorShape('locator.fill: <textarea id=x>Solveig Brattvold</textarea> value "Solveig"').includes('Solveig'));
check('review: URL fragment with an e-mail is dropped', sc.url('https://shop.test/app#solveig@post.test') === 'https://shop.test/app#…', sc.url('https://shop.test/app#solveig@post.test'));
check('review: digits glued to letters and unicode e-mails masked', !/9386011117947/.test(sc.text('IBAN NO9386011117947')) && sc.text('kåre.ødegård@post.no') === '{{email}}' && sc.text('code 123 456') === 'code {{number}}');
check('review: all-digit secrets need number boundaries (no false drop on timestamps)', S.secretIn({ started_at: '2026-12-02T10:00:00.000Z', steps: [{ ts: 1764670202026, obs: { snapHash: 'ab2026cd' } }] }, { secrets: [{ value: '2026', tag: 'card' }], profile: [] }) === null
  && SC.findSecret('zip 2026 here', { secrets: [{ value: '2026', tag: 'card' }], profile: [] }) === 'card');
{
  const lt = makeTask('t_late', { goal: 'buy a mug on late.localhost', site: 'late.localhost' });
  H.callHooks('onTaskStart', ctlOf(lt));
  H.callHooks('onToolUse', lt.id, 'hands_k1', `${PW}press_key`, { key: 'h' });
  H.callHooks('onToolResult', lt.id, 'hands_k1', result('ok'));
  H.callHooks('onToolUse', lt.id, 'hands_c1', `${PW}click`, { ref: 'e1' });
  H.callHooks('onToolResult', lt.id, 'hands_c1', result('ok'));
  emit({ t: 'evidence', id: 'hands_c1', tool: 'click', noop: true, ms: 1 });
  H.callHooks('onToolUse', lt.id, 'hands_f1', 'mcp__autopilot__finish_task', { summary: 'x' });
  H.callHooks('onTaskEnd', { ...lt, state: 'done', endedAt: Date.now() }, { ms: 1, modelCalls: 2 });
  H.callHooks('onToolResult', lt.id, 'hands_f1', result('finished'));
  await T.settled();
  const r = S.loadRecords().find((x) => x.run_id === 't_late')!;
  check('review: single letters are not key names', r.steps[0].value === '{{literal}}', r.steps[0].value);
  check('review: late finish result (hands) is recorded ok', r.steps[2].result.ok === true, r.steps[2]);
  check('review: no-op steps count as failing steps', ST.failingSteps([r]).some((f) => f.action === 'click'));
}
// ---------- purge ----------
const p1 = S.purge('t_a2');
check('purge one task', p1.records === 1 && !S.listRecordFiles().some((f) => f.includes('t_a2')));
S.purge();
check('purge all', !fs.existsSync(S.DATA_DIR()));

try { fs.rmSync(HOME, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); } catch { /* Windows locks */ }
console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
