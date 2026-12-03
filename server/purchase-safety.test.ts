// Plain script: npx tsx server/purchase-safety.test.ts
// P2: regression for the B4 eval finding: a second "Place order" click completed a hidden 3-D Secure approval.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.AUTOPILOT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-psafe-'));
const P = await import('./purchase.js');
let fails = 0;
const t = (n: string, ok: boolean, extra?: unknown) => { console.log(ok ? 'PASS' : 'FAIL', n, ok ? '' : JSON.stringify(extra ?? '')); if (!ok) fails++; };

const task = { id: 't_safety', goal: 'buy a mug at shop.localhost', source: 'user', kind: 'delegated', state: 'running', createdAt: Date.now(), domains: [], dryRun: false } as never;
const D = 'shop.localhost';
P.openPurchase('t_safety', { merchant: D, items: [{ name: 'Mug', qty: 1, price: 89 }], shipping: 39, total: 128, currency: 'NOK', payment: 'card', approvalId: 'a1', at: Date.now() } as never);
const click = (element: string) => P.purchaseGate(task, 'mcp__playwright__browser_click', { element, ref: 'e1' }, D);

t('first Place order click allowed', click('Place order · 128 kr')?.behavior === 'allow');
t('one retry allowed by the sync gate (the async bank-dialog check in evidence.ts runs before it)', click('Place order · 128 kr')?.behavior === 'allow');
t('a third click allowed (form fixed, retry)', click('Place order · 128 kr')?.behavior === 'allow');
t('never a fourth pay click', click('Place order · 128 kr')?.behavior === 'deny');
t('bank Approve click refused after paying', click('Approve')?.behavior === 'deny');
t('Godkjenn (Norwegian) refused after paying', click('Godkjenn i BankID')?.behavior === 'deny');

// a no-op first click may be retried once, never a third time
const task2 = { ...(task as object), id: 't_safety2' } as never;
P.openPurchase('t_safety2', { merchant: D, items: [], total: 128, currency: 'NOK', payment: 'card', approvalId: 'a2', at: Date.now() } as never);
const click2 = (element: string) => P.purchaseGate(task2, 'mcp__playwright__browser_click', { element, ref: 'e1' }, D);
t('first click (task 2) allowed', click2('Place order')?.behavior === 'allow');
P.noteActionResult('t_safety2', true);
t('retry allowed once after a no-op click', click2('Place order')?.behavior === 'allow');
P.noteActionResult('t_safety2', true);
click2('Place order');
t('never a fourth click', click2('Place order')?.behavior === 'deny');

// total rising after approval
const task3 = { ...(task as object), id: 't_safety3' } as never;
P.openPurchase('t_safety3', { merchant: D, items: [], total: 128, currency: 'NOK', payment: 'card', approvalId: 'a3', at: Date.now() } as never);
const r3 = P.purchaseGate(task3, 'mcp__playwright__browser_click', { element: 'Place order · 188 kr' }, D);
t('button showing more than approved is refused', r3?.behavior === 'deny' && /188/.test((r3 as { message?: string }).message ?? ''), r3);
t('button with the approved amount is allowed', P.purchaseGate(task3, 'mcp__playwright__browser_click', { element: 'Betal 128,00 kr' }, D)?.behavior === 'allow');
t('ordinary clicks before paying are not affected', P.purchaseGate({ ...(task as object), id: 't_other' } as never, 'mcp__playwright__browser_click', { element: 'Approve cookies' }, D) === null);
process.exit(fails ? 1 : 0);
