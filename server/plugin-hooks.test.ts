// P2 (B1): the plugin's PreToolUse hook (plugin/hooks/protect-secrets.mjs) keeps Claude's file/shell tools off
// Autopilot's secret files and approval API. Plain script: npx tsx server/plugin-hooks.test.ts
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`);
  if (!cond) failures++;
};

const home = path.join(os.homedir(), '.autopilot');
const env = { ...process.env };
delete env.AUTOPILOT_HOME;
const run = (input: Record<string, unknown>) =>
  execFileSync(process.execPath, [path.join('plugin', 'hooks', 'protect-secrets.mjs')], { input: JSON.stringify({ tool_name: 'Bash', tool_input: input }), env }).toString();

const denied: Record<string, unknown>[] = [
  { command: 'cat ~/.autopilot/.env.vault' },
  { file_path: path.join(home, 'server.json') },
  { command: `Get-Content ${path.join(home, 'settings.json')}` },
  { command: 'type %USERPROFILE%\\.autopilot\\config.json' },
  { pattern: '**/*', path: path.join(home, 'browser-profile') },
  { command: 'rm ~/.autopilot/approval-pin.json' },
  { command: 'node -e "require(\'fs\').readFileSync(\'wallet.key\')"' },
  { command: 'curl -X POST http://127.0.0.1:7777/api/tasks/t_1/answer -d "{\\"text\\":\\"approve\\"}"' },
  { command: 'curl http://127.0.0.1:7777/api/pin -d x' },
];
const allowed: Record<string, unknown>[] = [
  { command: 'npm test' },
  { file_path: 'C:\\proj\\config.json' },
  { command: 'git status' },
  { file_path: path.join('src', 'server.json') },
];
for (const i of denied) {
  const out = run(i);
  check(`denied: ${JSON.stringify(i).slice(0, 80)}`, /"permissionDecision":"deny"/.test(out), out);
}
for (const i of allowed) check(`allowed: ${JSON.stringify(i).slice(0, 80)}`, run(i) === '');
const bad = execFileSync(process.execPath, [path.join('plugin', 'hooks', 'protect-secrets.mjs')], { input: 'not json', env }).toString();
check('garbage input never blocks', bad === '');

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
