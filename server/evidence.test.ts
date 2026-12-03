// P2 B3: evidence parsing, no-op logic, stored-record hygiene, and the guard wiring (note appended after the scrub).
// Plain script: npx tsx server/evidence.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.AUTOPILOT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-evidence-'));
process.env.AUTOPILOT_WALLET_KEYSTORE = 'file';
const E = await import('./evidence.js');
const H = await import('./hooks.js');
const { createBrowserGuard } = await import('./guard.js');
const { createRedactor } = await import('./redact.js');
const { paths } = await import('./config.js');
import type { Task, TaskControl } from './types.js';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`);
  if (!cond) failures++;
};

// A click result as Playwright MCP 0.0.86 renders it (sections), snapshot linked to a file.
const clickText = (url: string, snapFile = 'page-1.yml') => `### Ran Playwright code
\`\`\`js
await page.getByRole('button', { name: 'Add to cart' }).click();
\`\`\`
### Page
- Page URL: ${url}
- Page Title: Kortkongen
### Snapshot
- [Snapshot](${snapFile})`;
const inline = `### Ran Playwright code
\`\`\`js
await page.locator('iframe[title="Card"]').contentFrame().getByRole('textbox', { name: 'Card number' }).fill('4242424242424242');
\`\`\`
### Open tabs
- 0: [Shop](https://shop.no/)
- 1: (current) [Pay](https://shop.no/checkout?token=abc)
### Page
- Page URL: https://shop.no/checkout?token=abc
### Snapshot
\`\`\`yaml
- button "Pay 128 kr"
\`\`\``;

const p1 = E.parseResult([clickText('http://kortkongen.localhost:8088/#/')]);
check('parse: url, snapshot file, code', p1.url === 'http://kortkongen.localhost:8088/#/' && p1.snapshotFile === 'page-1.yml' && /click\(\)/.test(p1.code ?? ''), p1);
const p2 = E.parseResult([inline]);
check('parse: inline yaml snapshot, current tab', p2.snapshot === '- button "Pay 128 kr"' && p2.currentTabUrl === 'https://shop.no/checkout?token=abc', p2);
check('page text further down cannot fake the URL header', E.parseResult(['### Result\nsome text\n  Page URL: https://evil.example/\n']).url === undefined);

// no-op logic
const base = { stateChanging: true, urlBefore: 'u', urlAfter: 'u', snapBefore: 'h', snapAfter: 'h', ok: true };
check('noop: same url + same snapshot after a click', E.isNoop(base));
check('not noop: url changed', !E.isNoop({ ...base, urlAfter: 'v' }));
check('not noop: snapshot changed', !E.isNoop({ ...base, snapAfter: 'h2' }));
check('not noop: reads are never no-ops', !E.isNoop({ ...base, stateChanging: false }));
check('not noop: unknown before-state', !E.isNoop({ ...base, snapBefore: undefined }));
check('not noop: failed action', !E.isNoop({ ...base, ok: false }));
check('state-changing classification', E.isStateChanging('mcp__playwright__browser_click', {}) && E.isStateChanging('mcp__playwright__browser_press_key', {})
  && E.isStateChanging('mcp__playwright__browser_type', { submit: true }) && !E.isStateChanging('mcp__playwright__browser_type', {})
  && !E.isStateChanging('mcp__playwright__browser_snapshot', {}) && !E.isStateChanging('mcp__playwright__browser_navigate', {}));

// hygiene
const stripped = E.stripValues(p2.code!);
check('locator code keeps the locator, drops typed values', !stripped.includes('4242') && stripped.includes("fill('…')") && stripped.includes("name: 'Card number'"), stripped);
check('selectOption arrays stripped', E.stripValues("await page.getByLabel('Size').selectOption(['XL', 'secret']);").includes("selectOption(['…']"));
check('goto URL literals lose query and token fragments', (() => {
  const s = E.stripValues("await page.goto('https://shop.no/verify?token=abc123#access_token=xyz');");
  return !s.includes('abc123') && !s.includes('xyz') && s.includes("goto('https://shop.no/verify?…#…')");
})(), E.stripValues("await page.goto('https://shop.no/verify?token=abc123#access_token=xyz');"));
check('selectOption object form stripped', !E.stripValues("await page.getByLabel('City').selectOption({ label: 'Oslo' });").includes('Oslo'));
check('stored URLs drop query strings', E.storableUrl('https://shop.no/checkout?token=abc#/pay') === 'https://shop.no/checkout?…#/pay');
check('appendNote keeps the output shape', (() => {
  const arr = E.appendNote([{ type: 'text', text: 'a' }], '\n[x]') as unknown[];
  const obj = E.appendNote({ content: [{ type: 'text', text: 'a' }] }, '\n[x]') as { content: unknown[] };
  return arr.length === 2 && obj.content.length === 2 && E.appendNote('a', ' b') === 'a b';
})());
check('taskDomains from goal and site', E.taskDomains({ goal: 'buy a pack on http://kortkongen.localhost:8088/ or elkjop.no', site: 'www.komplett.no' }).sort().join() === 'elkjop.no,komplett.no,kortkongen.localhost');

// ---------- guard wiring: the no-op note is appended to the SCRUBBED output; evidence lands on disk and the bus
const outDir = path.join(paths.home, '.playwright-mcp');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'page-1.yml'), '- button "Add to cart"\n- text: 89 kr');
fs.writeFileSync(path.join(outDir, 'page-2.yml'), '- button "Add to cart"\n- text: 89 kr'); // same content: nothing changed

const task = { id: 't_ev1', goal: 'g', source: 'user', kind: 'delegated', state: 'running', createdAt: Date.now(), domains: [] } as unknown as Task;
const ctl = { task, signal: new AbortController().signal } as unknown as TaskControl;
const redactor = createRedactor();
redactor.add('SuperSecret-123');
const guard = createBrowserGuard({ gate: async (_t, input) => ({ behavior: 'allow', updatedInput: input }), redactor, getCtl: () => ctl, getDomain: () => 'kortkongen.localhost' });
const events: any[] = [];
// fake bus for the evidence module (internalTools deps path)
H.collectHooks('internalTools', { bus: { emit: (e: unknown) => events.push(e), subscribe: () => () => {}, backlog: () => [] }, redactor, getCtl: () => ctl });
H.callHooks('onTaskStart', ctl);

const tool = 'mcp__playwright__browser_click';
H.callHooks('onToolUse', task.id, 'u1', tool, { target: 'e12', element: 'Add to cart' });
const r1 = [{ type: 'text', text: clickText('http://kortkongen.localhost:8088/#/', 'page-1.yml') }];
const o1 = await guard.post(tool, { target: 'e12' }, r1, 'u1');
H.callHooks('onToolResult', task.id, 'u1', { tool_use_id: 'u1', content: o1 });
check('first click: no note (no before-state)', o1 === r1 || JSON.stringify(o1) === JSON.stringify(r1), o1);

H.callHooks('onToolUse', task.id, 'u2', tool, { target: 'e12', element: 'Add to cart' });
const r2 = [{ type: 'text', text: clickText('http://kortkongen.localhost:8088/#/', 'page-2.yml') + '\nnote SuperSecret-123' }];
const o2 = await guard.post(tool, { target: 'e12' }, r2, 'u2') as { type: string; text: string }[];
H.callHooks('onToolResult', task.id, 'u2', { tool_use_id: 'u2', content: o2 });
const all = o2.map((b) => b.text).join('\n');
check('second identical click: no-op note appended', Array.isArray(o2) && o2.length === 2 && /nothing changed after this action/.test(o2[1].text), o2);
check('the original block is still scrubbed', !all.includes('SuperSecret-123'));

const ev = events.filter((e) => e.t === 'evidence');
check('evidence events on the bus (small, noop flagged)', ev.length === 2 && ev[0].noop === false && ev[1].noop === true && typeof ev[1].snapHash === 'string' && !('locatorCode' in ev[1]), ev);
const file = path.join(paths.runs, task.id, 'evidence.jsonl');
const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
check('evidence.jsonl has full records', lines.length === 2 && lines[1].noop === true && /getByRole\('button'/.test(lines[1].locatorCode) && Array.isArray(lines[1].keys), lines);
check('evidence.jsonl holds no input values or snapshot text', !fs.readFileSync(file, 'utf8').includes('89 kr') && !fs.readFileSync(file, 'utf8').includes('Add to cart"'));

// pre: non-browser tools untouched; browser tools pass when no hand-off is open
const pre = await guard.pre('mcp__playwright__browser_snapshot', {}, { signal: new AbortController().signal, toolUseID: 'x' } as never);
check('pre allows a browser action with no wall open', pre?.behavior === 'allow', pre);

H.callHooks('onTaskEnd', task, { ms: 1, modelCalls: 1 });
console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
