// Plain script: npx tsx server/vault.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-vault-'));
process.env.AUTOPILOT_HOME = home;
const { vaultSet, vaultList, withVault, vaultScrubHook, totp, generatePassword } = await import('./vault.js');
const { createRedactor } = await import('./redact.js');

let fails = 0;
const check = (name: string, ok: boolean) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) fails++; };

const PW = 'S3cret-Pass-for-mugs!';
vaultSet('nordic-mugs.localhost', 'password', PW);
vaultSet('github.com', 'totp', 'JBSWY3DPEHPK3PXP');

const allowGate = async (_t: string, input: Record<string, unknown>) => ({ behavior: 'allow' as const, updatedInput: input });
let domain: string | undefined = 'nordic-mugs.localhost';
const gate = withVault(allowGate as never, () => domain);
const opts = { signal: new AbortController().signal } as never;
const ph = '{{vault:nordic-mugs.localhost/password}}';

const r1 = await gate('mcp__playwright__browser_type', { ref: 'e12', text: ph }, opts);
check('placeholder is swapped for the real value in the browser call', r1?.behavior === 'allow' && (r1 as unknown as { updatedInput: { text: string } }).updatedInput.text === PW);

domain = 'evil.example';
const r2 = await gate('mcp__playwright__browser_type', { ref: 'e12', text: ph }, opts);
check('refused on another site', r2?.behavior === 'deny');
domain = 'shop.nordic-mugs.localhost';
const r2b = await gate('mcp__playwright__browser_type', { ref: 'e12', text: ph }, opts);
check('allowed on a subdomain of the site', r2b?.behavior === 'allow');
domain = 'nordic-mugs.localhost';

const r3 = await gate('Bash', { command: `echo ${ph}` }, opts);
check('refused outside the browser (Bash)', r3?.behavior === 'deny');
const r4 = await gate('mcp__playwright__browser_navigate', { url: `https://x.test/?p=${ph}` }, opts);
check('refused inside a URL', r4?.behavior === 'deny');
const r5 = await gate('mcp__playwright__browser_navigate', { url: `file:///${home}/.env.vault` }, opts);
check('vault file cannot be opened in the browser', r5?.behavior === 'deny');
const r6 = await gate('mcp__playwright__browser_type', { ref: 'e1', text: '{{vault:nordic-mugs.localhost/nope}}' }, opts);
check('unknown field is refused, not typed empty', r6?.behavior === 'deny');

domain = 'github.com';
const r7 = await gate('mcp__claude-in-chrome__computer', { action: 'type', text: '{{vault:github.com/totp}}' }, opts);
const code = (r7 as { updatedInput?: { text?: string } })?.updatedInput?.text ?? '';
check('totp placeholder types the current 6-digit code', /^\d{6}$/.test(code) && code === totp('JBSWY3DPEHPK3PXP'));

const denyGate = async () => ({ behavior: 'deny' as const, message: 'user denied' });
const r8 = await withVault(denyGate as never, () => 'nordic-mugs.localhost')('mcp__playwright__browser_type', { text: ph }, opts);
check('a denied approval is never filled', r8?.behavior === 'deny');

const hook = vaultScrubHook(createRedactor()).hooks[0];
const res = await hook({ tool_name: 'mcp__playwright__browser_type', tool_response: { content: [{ type: 'text', text: `await page.fill('#password', '${PW}') code ${code}` }] } } as never, undefined, { signal: new AbortController().signal } as never);
const scrubbed = JSON.stringify((res as { hookSpecificOutput?: { updatedMCPToolOutput?: unknown } }).hookSpecificOutput?.updatedMCPToolOutput ?? '');
check('tool results are scrubbed before the AI reads them', scrubbed.length > 0 && !scrubbed.includes(PW) && !scrubbed.includes(code));

check('list shows names only', JSON.stringify(vaultList()).indexOf(PW) < 0 && vaultList().length === 2);
const g = generatePassword();
check('generated passwords are strong', g.length === 20 && /[A-Z]/.test(g) && /[a-z]/.test(g) && /\d/.test(g) && /[^A-Za-z0-9]/.test(g));
check('totp matches the RFC 6238 test vector', totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000).slice(-6) === '287082');

fs.rmSync(home, { recursive: true, force: true });
console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
