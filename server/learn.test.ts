// P2 B2: runs server/learn/*.test.ts (npm test only scans server/*.test.ts). Plain script: npx tsx server/learn.test.ts
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'learn');
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');
let failed = 0;
for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.test.ts')).sort()) {
  console.log(`--- learn/${f}`);
  const r = spawnSync(process.execPath, [tsxCli, path.join(dir, f)], { stdio: 'inherit', env: process.env });
  if (r.status !== 0) failed++;
}
process.exit(failed ? 1 : 0);
