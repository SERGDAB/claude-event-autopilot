// P2 (Phase 0) contracts and plumbing: placeholders, hooks, per-task page URLs, task budget, BrowserGuard post.
// Plain script: npx tsx server/phase0.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.AUTOPILOT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-phase0-'));
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';
const { isPlaceholder } = await import('../contracts/flow.js');
const H = await import('./hooks.js');
const P = await import('./purchase.js');
const { makeBudget } = await import('./tasks.js');
const { createBrowserGuard } = await import('./guard.js');
const { createRedactor } = await import('./redact.js');
const { vaultSet } = await import('./vault.js');
import type { Task, TaskControl } from './types.js';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`);
  if (!cond) failures++;
};

// placeholders
check('placeholders accepted', ['{{profile.name}}', '{{vault:shop.no/password}}', '{{card:default/number}}', '{{task.qty}}', '{{inbox:code}}'].every(isPlaceholder));
check('literals and partial placeholders rejected', !['Ola', '{{secret.x}}', 'x {{task.q}}', '{{task.q}} y', '{{profile}}', 42].some(isPlaceholder));

// hooks
const seen: string[] = [];
const off = H.registerHooks({ onToolUse: (t, id, name) => seen.push(`${t}/${id}/${name}`), promptLines: () => ['LINE A'] });
H.registerHooks({ onToolUse: () => { throw new Error('boom'); } }); // must not break others
H.callHooks('onToolUse', 't1', 'u1', 'mcp__playwright__browser_click', { element: '{{vault:x.no/password}}' });
check('hooks called, a throwing hook is isolated', seen.join() === 't1/u1/mcp__playwright__browser_click', seen);
check('promptLines collected', H.collectHooks<string>('promptLines', {}).join() === 'LINE A');
off();
check('unregister works', H.collectHooks<string>('promptLines', {}).length === 0);

// per-task page URL: a task's own entry vs the no-task entry, newest wins
P.resetPurchases();
P.observePageUrl('https://a.example/x', 'tA');
check('task page', P.pageDomain('tA') === 'a.example');
P.observePageUrl('https://b.example/y', 'tB');
check('other task does not move it', P.pageDomain('tA') === 'a.example' && P.pageDomain('tB') === 'b.example');
P.observePageUrl('https://c.example/z');
check('no-task observation still seen (old single-task behaviour)', P.pageDomain('tA') === 'c.example');
P.resetPurchases('tA');
check('reset one task keeps the other', P.pageDomain('tA') === undefined && P.pageDomain('tB') === 'b.example');
P.resetPurchases();

// budget pauses while waiting for the user
{
  let fired = 0;
  const b = makeBudget(150, () => fired++);
  b.resume();
  await new Promise((r) => setTimeout(r, 80));
  b.pause();
  await new Promise((r) => setTimeout(r, 150));
  check('paused budget does not expire', fired === 0 && b.remaining() > 40, b.remaining());
  b.resume();
  await new Promise((r) => setTimeout(r, 120));
  check('budget expires once after resume', fired === 1);
  b.stop();
}

// BrowserGuard.post scrubs vault values out of browser results; pre still gates
{
  const redactor = createRedactor();
  vaultSet('shop.example', 'password', 'Sup3r-Secret-Pw!42');
  const task = { id: 'tG', goal: 'x', source: 'user', kind: 'delegated', state: 'running', createdAt: Date.now(), domains: [] } as Task;
  const ctl = { task, scopes: () => [], signal: new AbortController().signal } as unknown as TaskControl;
  const guard = createBrowserGuard({ gate: async (_t, input) => ({ behavior: 'allow', updatedInput: input }), redactor, getCtl: () => ctl, getDomain: () => 'shop.example' });
  const resp = [{ type: 'text', text: '### Page\n- Page URL: https://shop.example/login\nvalue: Sup3r-Secret-Pw!42' }];
  const out = await guard.post('mcp__playwright__browser_snapshot', {}, resp, 'u9');
  check('post scrubs vault value', !JSON.stringify(out).includes('Sup3r-Secret-Pw!42'), out);
  check('post tracks the page URL per task', P.pageDomain('tG') === 'shop.example');
  const pre = await guard.pre('mcp__playwright__browser_type', { target: 'e3', text: '{{vault:shop.example/password}}' }, { signal: new AbortController().signal, toolUseID: 'u10' } as never);
  check('pre substitutes the vault value for the browser only', pre?.behavior === 'allow' && (pre as any).updatedInput.text === 'Sup3r-Secret-Pw!42');
  const bad = await guard.pre('Bash', { command: 'echo {{vault:shop.example/password}}' }, { signal: new AbortController().signal, toolUseID: 'u11' } as never);
  check('pre denies placeholders outside the browser', bad?.behavior === 'deny');
  guard.reset('tG');
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
