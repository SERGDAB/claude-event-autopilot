// P2 E2: npx tsx server/autonomy.test.ts — usage-limit resume, transient retry, default site scope, timeout floor,
// dry-run identity / personal data, reversible clicks in Strict mode, uploads, playbook_save, test_image, preflight.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap-e2-')));
const home = path.join(tmp, 'home');
fs.mkdirSync(home, { recursive: true });
process.env.AUTOPILOT_HOME = home;

const A = await import('./autonomy.js');
const { createTaskManager } = await import('./tasks.js');
const { restorePlan } = await import('./task-store.js');
const { createGate } = await import('./gate.js');
const { withVault } = await import('./vault.js');
const { checkOperatorBinary } = await import('./claude-bin.js');
const { createRedactor } = await import('./redact.js');
type T = import('./types.js').Task;
type TaskControl = import('./types.js').TaskControl;
type Bus = import('./types.js').Bus;
type Operator = import('./types.js').Operator;
type UIEvent = import('../contracts/events.js').UIEvent;

let fails = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${!ok && extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`);
  if (!ok) fails++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- A1: classifier ----------
{
  const now = Date.parse('2026-12-02T03:06:49Z'); // 04:06 in Paris
  const real = "Claude Code returned an error result: You've hit your 5-hour limit · resets 6:40am (Europe/Paris) · out of usage credits";
  const s = A.classifySdkStop(real, now);
  check('limit: the real message from stop #11 is a limit', s?.kind === 'limit', s);
  check('limit: reset 06:40 Paris = 05:40Z, +60 s margin', s?.retryAt === Date.parse('2026-12-02T05:41:00Z'), s && new Date(s.retryAt).toISOString());
  check('limit: reset text kept for the note', /resets 6:40am/.test(s?.resetText ?? ''), s?.resetText);
  const past = A.classifySdkStop("You've hit your limit · resets 3am (UTC)", Date.parse('2026-12-02T05:00:00Z'));
  check('limit: a reset time already past means tomorrow', past?.retryAt === Date.parse('2026-12-03T03:01:00Z'), past && new Date(past.retryAt).toISOString());
  const epoch = A.classifySdkStop('Claude AI usage limit reached|1796190000', now);
  check('limit: old "|epoch" format', epoch?.kind === 'limit' && epoch.retryAt === 1796190000_000 + 60_000);
  const dated = A.classifySdkStop("You've reached your weekly limit, resets Dec 5, 5pm (UTC)", now);
  check('limit: dated reset', dated?.retryAt === Date.parse('2026-12-05T17:01:00Z'), dated && new Date(dated.retryAt).toISOString());
  const unknown = A.classifySdkStop('Usage limit reached for this account', now);
  check('limit: no time -> 30 min + margin', unknown?.retryAt === now + 31 * 60_000);
  const rate = A.classifySdkStop('API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}', now);
  check('rate limit -> limit kind, >= 60 s', rate?.kind === 'limit' && rate.retryAt >= now + 60_000);
  check('transient: ECONNRESET', A.classifySdkStop('fetch failed: read ECONNRESET', now)?.kind === 'transient');
  check('transient: overloaded / 529', A.classifySdkStop('API Error: 529 {"type":"overloaded_error"}', now)?.kind === 'transient');
  check('transient: ede_diagnostic', A.classifySdkStop('[ede_diagnostic] result_type=user stop_reason=tool_use', now)?.kind === 'transient');
  check('other errors: null', A.classifySdkStop('Error: max turns reached', now) === null && A.classifySdkStop(undefined, now) === null);
  check('limit: "5-hour limit reached ∙ resets 3pm" shape', A.classifySdkStop('5-hour limit reached ∙ resets 3pm', now)?.kind === 'limit');
  const justPassed = A.classifySdkStop("You've hit your limit · resets 5am (UTC)", Date.parse('2026-12-02T05:02:00Z'));
  check('limit: a reset that just passed means now, not tomorrow', justPassed?.retryAt === Date.parse('2026-12-02T05:01:00Z'), justPassed && new Date(justPassed.retryAt).toISOString());
  check('transient: a bare "529" in text is not enough', A.classifySdkStop('order 529 failed validation', now) === null);
  check('a shop "rate limit" word alone is not a limit', A.classifySdkStop('the shop says: rate limit on coupons', now) === null);
}

// ---------- A1/A9: who may re-run by itself ----------
{
  const base = { goal: 'g', source: 'claude_code' as const, kind: 'scenario' as const, dryRun: true };
  check('verdict: fresh dry-run test may resume after a limit', A.autoRetryVerdict(base, 'limit').ok);
  check('verdict: second time never', !A.autoRetryVerdict({ ...base, autoRetries: 1 }, 'limit').ok);
  check('verdict: after a state change never', !A.autoRetryVerdict({ ...base, stateChanged: 'Click "Registrer"' }, 'limit').ok);
  check('verdict: after a purchase request never', !A.autoRetryVerdict({ ...base, purchaseRequested: true }, 'transient').ok);
  check('verdict: provisioning never', !A.autoRetryVerdict({ ...base, provision: { service: 's', needs: [], mode: 'test' } }, 'transient').ok);
  check('verdict: hands never', !A.autoRetryVerdict({ ...base, intent: 'hands' }, 'transient').ok);
  const live = { goal: 'buy', source: 'claude_code' as const, kind: 'delegated' as const };
  check('verdict: a real (non-dry) task is not resumed after a limit', !A.autoRetryVerdict(live, 'limit').ok && /read-only, dry-run/.test(A.autoRetryVerdict(live, 'limit').why ?? ''));
  check('verdict: ... but an untouched one is retried after a transient error', A.autoRetryVerdict(live, 'transient').ok);
  check('verdict: eval tasks may resume after a limit', A.autoRetryVerdict({ ...live, source: 'eval' }, 'limit').ok);
  check('verdict: ended task never', !A.autoRetryVerdict({ ...base, state: 'failed' }, 'transient').ok);
  check('resume line only on the second attempt', A.resumePromptLine({}) === undefined && /empty it/.test(A.resumePromptLine({ autoRetries: 1 }) ?? ''));
}

// ---------- A9: timeout floor ----------
check('timeout: 10 s raised to 60 s', A.effectiveTimeoutMs(10_000).ms === 60_000 && A.effectiveTimeoutMs(10_000).raised);
check('timeout: 5 min kept, none stays none', A.effectiveTimeoutMs(300_000).ms === 300_000 && A.effectiveTimeoutMs(undefined).ms === undefined);

// ---------- A2: default site scope ----------
{
  const t = { goal: 'sign up', kind: 'scenario' as const, site: 'https://Kortkongen.localhost:8088/x' };
  const u = A.defaultSiteScope({ ...t, source: 'user' as const });
  check('default scope: user test with --site gets the host', JSON.stringify(u.allowSites) === '["kortkongen.localhost"]' && u.siteScopeDefault === true, u);
  check('default scope: agent sources never', !A.defaultSiteScope({ ...t, source: 'claude_code' as const }).allowSites && !A.defaultSiteScope({ ...t, source: 'mcp' as const }).allowSites);
  check('default scope: explicit [] opts out', A.defaultSiteScope({ ...t, source: 'user' as const, allowSites: [] }).allowSites?.length === 0);
  check('default scope: not for delegated tasks', !A.defaultSiteScope({ goal: 'x', kind: 'delegated' as const, source: 'user' as const, site: 'a.no' }).allowSites);
  check('user run: TTY and no agent env', A.isUserRun({ PATH: 'x' }, true));
  check('user run: not without a TTY', !A.isUserRun({ PATH: 'x' }, false));
  check('user run: not inside Claude Code / Codex', !A.isUserRun({ CLAUDECODE: '1' }, true) && !A.isUserRun({ CODEX_SANDBOX: 'seatbelt' }, true));
  check('destructive words (not cart removals)', A.isDestructive('Slett annonse') && A.isDestructive('Cancel subscription') && !A.isDestructive('Remove Delta Reign from cart') && !A.isDestructive('Publish listing'));
}

// ---------- A4 / A7: identity and personal data ----------
const profile = `# Profile\n- Name: Kari Nordmann\n- Mobile: +47 912 34 567\n- Email for receipts: kari@example.org\n- Street: Storgata 5\n- Postal code: 0155\n`;
{
  check('test hosts', A.isTestHost('kortkongen.localhost') && A.isTestHost('127.0.0.1') && A.isTestHost('shop.test') && !A.isTestHost('elkjop.no') && !A.isTestHost(undefined));
  const dryLocal = A.dryRunIdentityLine({ goal: 'buy on http://kortkongen.localhost:8088/', kind: 'delegated', dryRun: true, source: 'claude_code' });
  check('identity line: test identity on local shops', /Test Testesen/.test(dryLocal ?? '') && /local test site/.test(dryLocal ?? ''));
  const dryReal = A.dryRunIdentityLine({ goal: 'buy on elkjop.no', kind: 'delegated', dryRun: true, source: 'claude_code' });
  check('identity line: real shop -> stop before personal fields', /checkout reached, personal fields not filled/.test(dryReal ?? ''));
  check('identity line: none for real runs', A.dryRunIdentityLine({ goal: 'buy', kind: 'delegated', source: 'user' }) === undefined);

  const task = { kind: 'delegated' as const, dryRun: true, source: 'claude_code' as const, goal: 'buy on elkjop.no', params: undefined, site: undefined };
  const pd = (input: Record<string, unknown>, domain = 'elkjop.no', t: Record<string, unknown> = task) =>
    A.personalDataCheck({ task: t as never, domain, tool: 'mcp__playwright__browser_type', input, profile: () => profile });
  check('pd: profile name on a real shop is refused', !!pd({ element: 'Fornavn', ref: 'e1', text: 'Kari' }));
  check('pd: phone in another format is refused', !!pd({ element: 'Tlf', ref: 'e2', text: '91234567' }));
  check('pd: profile email is refused', !!pd({ element: 'E-post', ref: 'e3', text: 'KARI@example.org' }));
  check('pd: fake identity on a real shop is refused', /fake test identity/.test(pd({ element: 'Navn', ref: 'e4', text: 'Test Testesen' }) ?? ''));
  check('pd: anything into a name field is refused', !!pd({ element: 'Full name textbox', ref: 'e5', text: 'Ola Hansen' }));
  check('pd: a search query is fine', pd({ element: 'Search products', ref: 'e6', text: 'Delta Reign booster' }) === null);
  check('pd: own inbox placeholder is fine', pd({ element: 'E-post', ref: 'e7', text: '{{vault:elkjop.no/username}}' }) === null);
  check('pd: "Product name" field is not personal', pd({ element: 'Product name', ref: 'e8', text: 'TEST card' }) === null);
  check('pd: local test shop: identity allowed', pd({ element: 'Navn', ref: 'e9', text: 'Test Testesen' }, 'kortkongen.localhost') === null);
  check('pd: user-started dry run may use own data', pd({ element: 'Fornavn', ref: 'e1', text: 'Kari' }, 'elkjop.no', { ...task, source: 'user' }) === null);
  check('pd: scenario tests always checked', !!pd({ element: 'Fornavn', ref: 'e1', text: 'Kari' }, 'shop.example', { ...task, kind: 'scenario', source: 'user' }));
  check('pd: real (non-dry) tasks not checked', pd({ element: 'Fornavn', ref: 'e1', text: 'Kari' }, 'elkjop.no', { ...task, dryRun: undefined }) === null);
  check('pd: postal code refused without --postal', !!pd({ element: 'Postnummer', ref: 'p1', text: '0155' }));
  const postalTask = { ...task, goal: 'Find offers. Check these shops: elkjop.no, komplett.no.', params: { postal: { code: '0155' } } };
  check('pd: --postal: postal code into a postal field on a named shop', pd({ element: 'Postnummer', ref: 'p1', text: '0155' }, 'elkjop.no', postalTask) === null);
  check('pd: --postal: not on another shop', !!pd({ element: 'Postnummer', ref: 'p1', text: '0155' }, 'power.no', postalTask));
  check('pd: --postal: not into another field', !!pd({ element: 'Søk', ref: 'p2', text: '0155 Oslo' }, 'elkjop.no', postalTask));
  check('pd: --postal: other personal data still refused', !!pd({ element: 'Fornavn', ref: 'e1', text: 'Kari' }, 'elkjop.no', postalTask));
  check('pd: own inbox typed literally into "Email address" is fine', pd({ element: 'Email address', ref: 'm', text: 'kortkongen-x@mail.tm' }) === null);
  check('pd: a price equal to the postal code is fine', pd({ element: 'Price', ref: 'pr', text: '0155' }) === null);
  check('pd: key-by-key name into a name field is refused, Enter is not typing', !!pd({ element: 'Fornavn', ref: 'k', key: 'K' }) && pd({ element: 'Fornavn', ref: 'k', key: 'Enter' }) === null);
  check('pd: fill_form fields checked', !!A.personalDataCheck({ task: task as never, domain: 'elkjop.no', tool: 'mcp__playwright__browser_fill_form', input: { fields: [{ name: 'Mobil', type: 'textbox', ref: 'x', value: '+47 91234567' }] }, profile: () => profile }));
}

// ---------- A10: reversible clicks ----------
{
  const pw = 'mcp__playwright__browser_click';
  check('reversible: add to cart', A.isReversibleClick(pw, { element: 'Add to cart button', ref: 'e1' }));
  check('reversible: Legg i handlekurv', A.isReversibleClick(pw, { element: 'Legg i handlekurv', ref: 'e1' }));
  check('reversible: remove from cart', A.isReversibleClick(pw, { element: 'Remove Delta Reign from cart', ref: 'e1' }));
  check('reversible: filters, sort, next page, menu', A.isReversibleClick(pw, { element: 'Filter: in stock', ref: 'e' }) && A.isReversibleClick(pw, { element: 'Sort by price', ref: 'e' }) && A.isReversibleClick(pw, { element: 'Neste side', ref: 'e' }) && A.isReversibleClick('computer', { action: 'left_click', action_summary: 'Opens the Filters menu' }));
  check('not reversible: continue / checkout / log out / login', !A.isReversibleClick(pw, { element: 'Continue to checkout', ref: 'e' }) && !A.isReversibleClick(pw, { element: 'Open menu and log out', ref: 'e' }) && !A.isReversibleClick(pw, { element: 'Logg inn', ref: 'e' }));
  check('not reversible: typing, unlabelled, double click', !A.isReversibleClick('computer', { action: 'type', text: 'x' }) && !A.isReversibleClick(pw, { ref: 'e1' }) && !A.isReversibleClick(pw, { element: 'Add to cart', ref: 'e', doubleClick: true }));
  check('reversible: open the cart (seen live: "Cart link")', A.isReversibleClick(pw, { element: 'Cart link', target: 'e42' }) && A.isReversibleClick(pw, { element: 'View cart (1)', ref: 'e' }) && !A.isReversibleClick(pw, { element: 'Cart: go to checkout', ref: 'e' }));
  // P2 E2 code review: whole-label matching
  check('not reversible: Skjul annonse / Like page 2 / Add friend to group bag / remove-and-checkout',
    !A.isReversibleClick(pw, { element: 'Skjul annonse', ref: 'e' }) && !A.isReversibleClick(pw, { element: 'Like page 2', ref: 'e' }) &&
    !A.isReversibleClick(pw, { element: 'Add friend to group bag', ref: 'e' }) && !A.isReversibleClick(pw, { element: 'Remove from cart and proceed to checkout', ref: 'e' }) &&
    !A.isReversibleClick(pw, { element: 'Report filter', ref: 'e' }) && !A.isReversibleClick(pw, { element: 'Expand membership', ref: 'e' }));
  check('reversible: product-prefixed add, trash-to-remove from cart', A.isReversibleClick(pw, { element: 'Delta Reign Booster Add to cart button', ref: 'e' }) && A.isReversibleClick(pw, { element: 'Trash icon to remove the Delta Reign booster from the cart', ref: 'e' }));
  check('not reversible: add to cart and pay', !A.isReversibleClick(pw, { element: 'Add to cart and pay now', ref: 'e' }));
}

// ---------- A6: playbook_save ----------
{
  const dir = path.join(home, 'playbooks');
  const red = createRedactor();
  red.add('s3cretValue!');
  const ok = A.savePlaybook({ domain: 'Kortkongen.localhost', markdown: '# kk\nLogin: {{vault:kortkongen.localhost/username}}\nold pw s3cretValue!\n', visited: ['kortkongen.localhost'], redactor: red, dir });
  const body = ok.file ? fs.readFileSync(ok.file, 'utf8') : '';
  check('playbook: saved, placeholder kept, secret masked', ok.ok && ok.isNew === true && body.includes('{{vault:kortkongen.localhost/username}}') && !body.includes('s3cretValue!'), ok);
  check('playbook: no temp files left', fs.readdirSync(dir).every((f) => !f.endsWith('.tmp')));
  check('playbook: second save is an update', A.savePlaybook({ domain: 'kortkongen.localhost', markdown: '# kk v2', visited: ['kortkongen.localhost'], dir }).isNew === false);
  check('playbook: parent domain of a visited one is fine', A.savePlaybook({ domain: 'elkjop.no', markdown: '# e', visited: ['www.shop.elkjop.no'], dir }).ok);
  check('playbook: not visited -> refused', !A.savePlaybook({ domain: 'evil.com', markdown: '# x', visited: ['kortkongen.localhost'], dir }).ok);
  check('playbook: traversal / device names refused', !A.savePlaybook({ domain: '../x.md', markdown: '# x', visited: ['x.md'], dir }).ok && !A.savePlaybook({ domain: 'con.no', markdown: '# x', visited: ['con.no'], dir }).ok);
  check('playbook: card placeholder or number refused', !A.savePlaybook({ domain: 'elkjop.no', markdown: '{{card:default/number}}', visited: ['elkjop.no'], dir }).ok && !A.savePlaybook({ domain: 'elkjop.no', markdown: 'card 4242 4242 4242 4242', visited: ['elkjop.no'], dir }).ok);
  check('playbook: an EAN-13 barcode is not a card number', A.savePlaybook({ domain: 'elkjop.no', markdown: 'EAN 7070866001234', visited: ['elkjop.no'], dir }).ok);
  check('playbook: size cap', !A.savePlaybook({ domain: 'elkjop.no', markdown: 'x'.repeat(A.PLAYBOOK_MAX_BYTES + 1), visited: ['elkjop.no'], dir }).ok);
  // vault guard: only playbook_save's markdown may carry a placeholder, as text
  let gated = 0;
  const vg = withVault(async (_t, input) => { gated++; return { behavior: 'allow', updatedInput: input }; }, () => 'kortkongen.localhost');
  const o = { signal: new AbortController().signal, toolUseID: 'x' } as never;
  const r1 = await vg('mcp__autopilot__playbook_save', { domain: 'kortkongen.localhost', markdown: 'type {{vault:kortkongen.localhost/password}}' }, o);
  check('vault guard: playbook_save markdown may mention a placeholder (not substituted)', !!r1 && r1.behavior === 'allow' && JSON.stringify((r1 as { updatedInput: unknown }).updatedInput).includes('{{vault:') && gated === 1);
  const r2 = await vg('mcp__autopilot__playbook_save', { domain: '{{vault:a/b}}', markdown: 'x' }, o);
  const r3 = await vg('Write', { file_path: 'playbooks/x.md', content: '{{vault:a/b}}' }, o);
  check('vault guard: elsewhere still refused', r2?.behavior === 'deny' && r3?.behavior === 'deny');
}

// ---------- A5: test_image ----------
{
  const r = A.makeTestImage('t_abc', 'TEST', path.join(home, 'uploads'));
  const png = r.file ? fs.readFileSync(r.file) : Buffer.alloc(0);
  check('test image: a PNG under uploads/tasks/<task>/', r.ok && png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && r.file!.includes(path.join('uploads', 'tasks', 't_abc')));
  for (let i = 0; i < 12; i++) A.makeTestImage('t_cap', 'X', path.join(home, 'uploads'));
  check('test image: at most 10 per task', fs.readdirSync(path.join(home, 'uploads', 'tasks', 't_cap')).length === A.TEST_IMAGES_PER_TASK && !A.makeTestImage('t_cap', 'X', path.join(home, 'uploads')).ok);
  check('test image: bad task id refused', !A.makeTestImage('../x').ok);
}

// ---------- A8: preflight ----------
{
  const missing = await checkOperatorBinary({ resolve: () => ({ error: 'pkg is not installed' }) });
  check('preflight: missing binary -> error + fix', !missing.ok && /not installed/.test((missing as { error: string }).error) && /reinstall/.test((missing as { fix: string }).fix));
  const fakeBin = path.join(tmp, 'claude-fake.exe');
  fs.writeFileSync(fakeBin, '');
  let runs = 0;
  const bad = await checkOperatorBinary({ resolve: () => ({ path: fakeBin }), run: async () => { runs++; return { ok: false, out: 'EACCES' }; } });
  check('preflight: a binary that does not start -> error', !bad.ok && /did not start \(EACCES\)/.test((bad as { error: string }).error));
  const good = await checkOperatorBinary({ resolve: () => ({ path: fakeBin }), run: async () => { runs++; return { ok: true, out: '2.1.0' }; } });
  const again = await checkOperatorBinary({ resolve: () => ({ path: fakeBin }), run: async () => { runs++; return { ok: true, out: '2.1.0' }; } });
  check('preflight: ok, and checked once per path', good.ok && again.ok && runs === 2, runs);
}

// ---------- TaskManager: requeue, hold, resume ----------
{
  const events: UIEvent[] = [];
  const bus: Bus = { emit: (e) => { events.push(e); }, subscribe: () => () => {}, backlog: () => [] };
  const runs: string[] = [];
  let mode: 'limit' | 'transient' | 'changed' = 'limit';
  const operator = {
    async runTask(ctl: TaskControl) {
      runs.push(ctl.task.id);
      const attempt = runs.filter((x) => x === ctl.task.id).length;
      if (ctl.task.goal.startsWith('setup')) { const a = await ctl.ask({ question: 'setup', kind: 'setup' }); ctl.finish(a); return; }
      if (attempt === 1 && ctl.task.goal !== 'plain' && ctl.task.intent !== 'hands') {
        if (mode === 'changed') ctl.noteAction?.('Click "Registrer"');
        const r = ctl.requeue!({ kind: mode === 'transient' ? 'transient' : 'limit', retryAt: Date.now() + 250, reason: "You've hit your limit" });
        if (!r.ok) ctl.fail(`not requeued: ${r.why}`);
        return;
      }
      ctl.finish('ok');
    },
    interrupt: async () => {}, close: async () => {}, sendUserText() {}, setCareful() {},
  } as unknown as Operator;
  const tm = createTaskManager({ bus, operator, holdTickMs: 20 });
  const a = tm.create({ goal: 'dry test', source: 'claude_code', kind: 'scenario', dryRun: true, timeoutMs: 10_000 });
  check('create: timeout raised to 60 s', tm.get(a.id)!.timeoutMs === 60_000);
  await sleep(60);
  const v1 = tm.view(a.id)!;
  check('limit: task waits as queued with waitingLimit (not failed)', v1.state === 'queued' && !!v1.waitingLimit, v1);
  check('limit: waiting_limit note on task_state', events.some((e) => e.t === 'task_state' && e.id === a.id && e.state === 'queued' && /^waiting_limit:/.test(e.note ?? '')));
  const b = tm.create({ goal: 'plain', source: 'claude_code', kind: 'delegated' });
  const h = tm.create({ goal: 'hands', source: 'mcp', kind: 'delegated', intent: 'hands' });
  await sleep(60);
  check('hold: other operator tasks wait too', tm.view(b.id)!.state === 'queued' && !!tm.view(b.id)!.waitingLimit);
  check('hold: hands tasks are not held', tm.view(h.id)!.state === 'done');
  const w = await tm.wait(a.id, 3);
  for (let i = 0; i < 100 && tm.view(b.id)!.state !== 'done'; i++) await sleep(20);
  check('resume: the waiting task ran again first and finished', tm.view(a.id)!.state === 'done' && runs.filter((x) => x === a.id).length === 2 && runs.indexOf(b.id) > runs.lastIndexOf(a.id), { w, runs });
  check('resume: second attempt noted', events.some((e) => e.t === 'task_state' && e.id === a.id && e.state === 'running' && /second attempt/.test(e.note ?? '')));

  const c = tm.create({ goal: 'dry again', source: 'claude_code', kind: 'scenario', dryRun: true });
  await sleep(40);
  // resumes once, then finishes (the fake fails on the 1st attempt only); a 2nd stop would be refused:
  for (let i = 0; i < 100 && tm.view(c.id)!.state !== 'done'; i++) await sleep(20);
  check('limit: resumes once', tm.view(c.id)!.state === 'done' && (tm.get(c.id) as T & { autoRetries?: number }).autoRetries === 1);

  mode = 'changed';
  const d = tm.create({ goal: 'dry signup', source: 'claude_code', kind: 'scenario', dryRun: true });
  for (let i = 0; i < 100 && tm.view(d.id)!.state === 'queued'; i++) await sleep(10);
  for (let i = 0; i < 50 && tm.view(d.id)!.state === 'running'; i++) await sleep(10);
  const vd = tm.view(d.id)!;
  check('limit after a state change: failed with the reason and limitHit, not resumed', vd.state === 'failed' && /already changed something/.test(vd.summary ?? '') && !!vd.limitHit, vd);
  await sleep(320); // let the hold from that stop pass

  mode = 'transient';
  const e = tm.create({ goal: 'real buy', source: 'claude_code', kind: 'delegated' });
  let sawLimit = false;
  for (let i = 0; i < 150 && tm.view(e.id)!.state !== 'done'; i++) { if (tm.view(e.id)!.waitingLimit) sawLimit = true; await sleep(20); }
  check('transient: the short retry hold is not shown as a usage limit', !sawLimit);
  check('transient: an untouched real task is retried once', tm.view(e.id)!.state === 'done' && runs.filter((x) => x === e.id).length === 2);

  const s1 = tm.create({ goal: 'setup dry', source: 'claude_code', kind: 'delegated', dryRun: true });
  for (let i = 0; i < 100 && tm.view(s1.id)!.state !== 'done'; i++) await sleep(10);
  check('dry run: setup ask answered by the server, no form', tm.view(s1.id)!.summary?.startsWith('No setup form in a dry run') === true && !events.some((x) => x.t === 'ask' && x.taskId === s1.id));

  const u = tm.create({ goal: 'plain', source: 'user', kind: 'scenario', site: 'shop.example' });
  check('create: user test gets default site scope', JSON.stringify(tm.get(u.id)!.allowSites) === '["shop.example"]' && tm.get(u.id)!.siteScopeDefault === true);
}

// ---------- restore: a waiting task keeps waiting across a restart ----------
{
  const now = Date.now();
  const row = { id: 't_w', goal: 'g', source: 'claude_code', kind: 'scenario', dryRun: true, state: 'queued', createdAt: now - 3 * 3600_000, domains: [], autoRetries: 1, waitingLimit: { resetAt: now + 3600_000, reason: 'limit' } };
  check('restore: waiting task resumes (not "interrupted")', restorePlan([row as never], now)[0].action === 'resume');
  check('restore: not after autopilot stop', restorePlan([row as never], now, { stoppedOnPurpose: true })[0].action === 'interrupt');
  check('restore: not from an altered copy', restorePlan([{ ...row, altered: true } as never], now)[0].action === 'interrupt');
}

// ---------- gate: Strict mode, default scope, uploads, personal data, state-change notes ----------
{
  fs.writeFileSync(path.join(home, 'profile.md'), profile);
  const approvals: string[] = [];
  const notes: string[] = [];
  const mk = (over: Partial<T> = {}): TaskControl => {
    const task: T = { id: 'tg', goal: 'g', source: 'user', kind: 'scenario', state: 'running', createdAt: 0, domains: [], ...over };
    return {
      task, setState() {}, ask: async () => '', finish() {}, fail() {}, addDomain() {},
      approve: async (req) => { approvals.push(req.action); return { decision: 'approved' }; },
      scopes: () => (task.allowSites ?? []).map((s) => `site:${s}`), signal: new AbortController().signal,
      noteAction: (w) => { notes.push(w); },
    };
  };
  const bus: Bus = { emit() {}, subscribe: () => () => {}, backlog: () => [] };
  let ctx = { home, ctl: mk(), careful: true, bus };
  const gate = createGate(() => ctx);
  const opts = { signal: new AbortController().signal, toolUseID: 'x', requestId: 'r', mcpServer: { name: 'playwright', source: 'http' } } as never;
  const call = (tool: string, input: Record<string, unknown>) => gate(`mcp__playwright__${tool}`, input, opts) as Promise<{ behavior: string; message?: string }>;
  await call('browser_navigate', { url: 'https://shop.example/' });
  let n = approvals.length;
  const r1 = await call('browser_click', { element: 'Add to cart button', ref: 'e1' });
  check('strict: add to cart allowed without a card, no state-change note', r1.behavior === 'allow' && approvals.length === n && notes.length === 0);
  await call('browser_click', { element: 'Continue', ref: 'e2' });
  check('strict: other clicks still ask and are noted', approvals.length === n + 1 && notes.length === 1);
  ctx = { ...ctx, careful: false, ctl: mk({ allowSites: ['shop.example'], siteScopeDefault: true }) };
  await call('browser_navigate', { url: 'https://shop.example/annonser' });
  n = approvals.length;
  await call('browser_click', { element: 'Publiser annonse', ref: 'e3' });
  check('default scope: publish on the named site passes', approvals.length === n);
  await call('browser_click', { element: 'Slett annonse', ref: 'e4' });
  check('default scope: delete still asks', approvals.length === n + 1);
  await call('browser_evaluate', { function: '() => fetch("/x", {method: "DELETE"})' });
  check('default scope: scripts still ask', approvals.length === n + 2);
  await call('browser_click', { element: 'Fjern annonse', ref: 'e5' });
  await call('browser_click', { element: 'Avslutt konto', ref: 'e6' });
  check('default scope: fjern / avslutt (not in the RISKY list) still ask', approvals.length === n + 4);
  ctx = { ...ctx, ctl: mk({ allowSites: ['shop.example'] }) };
  n = approvals.length;
  await call('browser_click', { element: 'Slett annonse', ref: 'e4' });
  check('explicit --allow-site: delete passes as before (suite cleanup)', approvals.length === n);
  // uploads
  const img = A.makeTestImage('tg', 'TEST').file!;
  n = approvals.length;
  const up = await call('browser_file_upload', { paths: [img] });
  check('upload: test image from uploads/ passes', up.behavior === 'allow' && approvals.length === n);
  const outside = path.join(tmp, 'photo.jpg'); fs.writeFileSync(outside, 'x');
  await call('browser_file_upload', { paths: [outside] });
  check('upload: a file outside uploads/ asks', approvals.length === n + 1);
  const sec = await call('browser_file_upload', { paths: [path.join(home, '.env.vault')] });
  const sj = await call('browser_file_upload', { paths: [path.join(home, 'server.json')] });
  check('upload: secrets are refused', sec.behavior === 'deny' && sj.behavior === 'deny');
  // personal data in a test on a real site
  const pdr = await call('browser_type', { element: 'Fornavn', ref: 'f1', text: 'Kari' });
  check('gate: personal data in a test on a real site is refused', pdr.behavior === 'deny' && /personal data/.test((pdr as { message: string }).message));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
