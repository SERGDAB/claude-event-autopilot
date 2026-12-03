// Live smoke test of the mail.tm provider: node scripts/mailbox-smoke.mjs
// Creates ONE real mail.tm address, lists its (empty) inbox, prints the address, exits 0.
// Uses a throwaway AUTOPILOT_HOME so the real vault is never touched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'tsx/esm/api';

process.env.AUTOPILOT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-mail-smoke-'));
register();
const mb = await import('../server/mailbox.ts');

let code = 0;
try {
  const p = mb.getProvider('mailtm');
  const { address, password } = await p.createAddress('smoke.example');
  const list = await p.list(address, password);
  console.log(`mail.tm address: ${address}`);
  console.log(`inbox: ${list.length} message(s)`);
} catch (e) {
  console.error(`mailbox smoke failed: ${e.message}`);
  code = 1;
}
fs.rmSync(process.env.AUTOPILOT_HOME, { recursive: true, force: true });
process.exit(code);
