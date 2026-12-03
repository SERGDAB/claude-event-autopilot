#!/usr/bin/env node
// P2 E3: run the plugin's eval suite (plugin/evals) with the official `claude plugin eval` (Claude Code 2.1.269+).
//   node scripts/plugin-evals.mjs check            the deterministic checks only (no model): server/plugin-evals.test.ts
//   node scripts/plugin-evals.mjs tools            regenerate plugin/evals/mocks/autopilot/_tools.json from the real server
//   node scripts/plugin-evals.mjs run [args...]    the live suite (model calls on your account; with and without the plugin)
//
// `run` uses the Claude binary bundled with the Agent SDK (node_modules/@anthropic-ai/claude-agent-sdk-<os>-<arch>), or
// CLAUDE_BIN. Defaults: --trust-plugin (nothing is written to your Claude config's trust list), --mocks record (the
// plugin's real MCP server and daemon never start; tools answer from plugin/evals/mocks), --no-publish, --threshold 0.8,
// --max-cost-usd 5, results in plugin/evals/results/<time>/ (git-ignored). Each run uses a temporary home and config made
// by `claude plugin eval` itself; your ~/.claude settings, hooks, MCP servers and plugins are not loaded or changed.
// Extra args pass through, e.g.: run --case 'trigger/*' --runs 1   |   run --tag task --ablation none
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIN = [2, 1, 269];
const [cmd = 'check', ...rest] = process.argv.slice(2);
const tsx = () => createRequire(import.meta.url).resolve('tsx/cli');

function claudeBin() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  try {
    const dir = path.dirname(createRequire(path.join(ROOT, 'package.json')).resolve(`${pkg}/package.json`));
    if (fs.existsSync(path.join(dir, exe))) return path.join(dir, exe);
  } catch { /* not installed */ }
  return null;
}
const newer = (v) => { for (let i = 0; i < 3; i++) { if ((v[i] ?? 0) !== MIN[i]) return (v[i] ?? 0) > MIN[i]; } return true; };

if (cmd === 'check' || cmd === 'tools') {
  const args = cmd === 'check' ? [tsx(), path.join(ROOT, 'server', 'plugin-evals.test.ts')] : [tsx(), path.join(ROOT, 'server', 'plugin-evals.ts'), '--write-tools'];
  const r = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, AUTOPILOT_HANDS_NO_REGISTER: '1' } });
  process.exit(r.status ?? 1);
}
if (cmd !== 'run') { console.error('usage: node scripts/plugin-evals.mjs check | tools | run [claude plugin eval args]'); process.exit(2); }

const bin = claudeBin();
if (!bin) { console.error('No Claude binary: run npm install (with optional deps), or set CLAUDE_BIN.'); process.exit(2); }
const ver = spawnSync(bin, ['--version'], { encoding: 'utf8', windowsHide: true });
const v = /(\d+)\.(\d+)\.(\d+)/.exec(ver.stdout ?? '')?.slice(1).map(Number);
if (!v || !newer(v)) { console.error(`claude plugin eval needs Claude Code ${MIN.join('.')}+; ${bin} is ${ver.stdout?.trim() || 'unknown'}.`); process.exit(2); }
// the deterministic checks first: a broken suite should not spend model calls
const pre = spawnSync(process.execPath, [tsx(), path.join(ROOT, 'server', 'plugin-evals.test.ts')], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, AUTOPILOT_HANDS_NO_REGISTER: '1' } });
if (pre.status !== 0) { console.error('plugin eval suite has problems (see above); fix them before a live run.'); process.exit(1); }
const has = (f) => rest.some((a) => a === f || a.startsWith(`${f}=`));
const args = ['plugin', 'eval', '.',
  ...(has('--trust-plugin') ? [] : ['--trust-plugin']),
  ...(has('--no-publish') || has('--publish-report') ? [] : ['--no-publish']),
  ...(has('--threshold') ? [] : ['--threshold', '0.8']),
  ...(has('--max-cost-usd') ? [] : ['--max-cost-usd', '5']),
  ...rest];
console.error(`> ${path.basename(bin)} ${args.join(' ')}   (Claude Code ${v.join('.')})`);
const r = spawnSync(bin, args, { cwd: ROOT, stdio: 'inherit', windowsHide: true, env: { ...process.env, AUTOPILOT_HANDS_NO_REGISTER: '1' } });
process.exit(r.status ?? 1);
