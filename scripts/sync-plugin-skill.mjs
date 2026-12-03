#!/usr/bin/env node
// Copies the canonical skill (skill/SKILL.md) into the Claude Code plugin
// (plugin/skills/autopilot/SKILL.md). Edit skill/SKILL.md, never the copy, then run:
//   node scripts/sync-plugin-skill.mjs           # write the copy
//   node scripts/sync-plugin-skill.mjs --check   # exit 1 if the copy is stale
//
// Why a copy: the plugin's skills directory is plugin/skills/ (the plugin root is the repo since P2 B1, but
// skill/SKILL.md is also what `autopilot install --target codex` copies), and one source keeps both in step.
//
// The only change made to the text: an `allowed-tools` frontmatter line is added, which lets Claude use the read-only
// Autopilot MCP tools and the task CLI commands without a prompt during the turn that invokes the skill
// (https://code.claude.com/docs/en/skills, "allowed-tools"). Acting tools (browser_act, request_purchase, ...) keep
// Claude Code's own permission prompt.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'skill', 'SKILL.md');
const dest = join(root, 'plugin', 'skills', 'autopilot', 'SKILL.md');
// Only task and read-only commands run without a prompt. Card/pay changes are refused by the CLI unless a person runs
// them in a real terminal, and the server refuses purchase approvals that don't come from the cockpit or such a terminal.
// P2 (B1): plugin MCP tools are named mcp__plugin_<plugin>_<server>__<tool>.
const MCP = (t) => `mcp__plugin_autopilot_autopilot__${t}`;
const ALLOWED = 'allowed-tools: ' + ['hands_start', 'browser_snapshot', 'browser_find', 'read_page_text', 'vault_list', 'autopilot_wait', 'autopilot_status', 'autopilot_setup_status'].map(MCP).join(', ') + ', Bash(autopilot do *), Bash(autopilot test *), Bash(autopilot board), Bash(autopilot wait *), Bash(autopilot answer *), Bash(autopilot cancel *), Bash(autopilot actions *), Bash(autopilot doctor), Bash(autopilot pay status), Bash(autopilot card list), Bash(autopilot vault list), Bash(autopilot vault list *), Bash(autopilot provision *)';

function render(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/);
  if (!m) throw new Error(`${src}: expected YAML frontmatter starting with ---`);
  if (/^allowed-tools\s*:/m.test(m[1])) return text; // canonical file already sets it
  const front = m[1] + eol + ALLOWED;
  return `---${eol}${front}${eol}---${m[2]}` + text.slice(m[0].length);
}

const want = render(readFileSync(src, 'utf8'));
const have = existsSync(dest) ? readFileSync(dest, 'utf8') : null;

if (process.argv.includes('--check')) {
  if (have !== want) {
    console.error(`${dest} is out of date; run: node scripts/sync-plugin-skill.mjs`);
    process.exit(1);
  }
  console.log('plugin skill is in sync');
} else {
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, want);
  console.log(`${have === want ? 'unchanged' : 'wrote'} ${dest}`);
}
