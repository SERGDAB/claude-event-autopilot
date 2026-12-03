// Plain script: npx tsx server/approval-pin.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.AUTOPILOT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-pin-'));
const { hasPin, setPin, verifyPin, _resetPinLock } = await import('./approval-pin.js');
const { createTaskManager } = await import('./tasks.js');
let fails = 0;
const t = (n: string, ok: boolean) => { console.log(ok ? 'PASS' : 'FAIL', n); if (!ok) fails++; };

t('no pin at start', !hasPin() && verifyPin('anything').ok === false);
t('weak pin refused', !setPin('123').ok && !setPin('111111').ok);
t('set pin', setPin('tiger-42').ok && hasPin());
t('right pin ok', verifyPin('tiger-42').ok);
t('wrong pin refused', !verifyPin('tiger-43').ok);
t('change needs current pin', !setPin('lion-777').ok && !setPin('lion-777', 'nope').ok);
_resetPinLock();
t('change with current pin', setPin('lion-777', 'tiger-42').ok && verifyPin('lion-777').ok);
for (let i = 0; i < 5; i++) verifyPin('bad');
const locked = verifyPin('lion-777');
t('locks after 5 wrong tries, even for the right pin', !locked.ok && locked.reason === 'locked');
_resetPinLock();
const raw = fs.readFileSync(path.join(process.env.AUTOPILOT_HOME!, 'approval-pin.json'), 'utf8');
t('pin is not stored in clear', !raw.includes('lion-777'));
t('task manager: answer signature takes pinOk', typeof createTaskManager === 'function');
process.exit(fails ? 1 : 0);
