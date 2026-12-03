#!/usr/bin/env node
// P2 (B1): PreToolUse hook of the Autopilot plugin. In hands mode the brain is the user's own Claude session, which has
// file and shell tools. This hook denies those tools on Autopilot's secret files: the vault, the wallet and its key, the
// approval PIN, the spend ledger, the payment settings, the daemon token (server.json, .cockpit-token) and the browser
// profile (session cookies). Defence in depth, not a sandbox: it only sees Claude's own tool calls.
// Reads the hook input (JSON) on stdin; prints a deny decision or nothing. Always exits 0.
import os from 'node:os';
import path from 'node:path';

const HOME = path.resolve(process.env.AUTOPILOT_HOME || path.join(os.homedir(), '.autopilot'));
const norm = (s) => s.toLowerCase().replace(/\\\\/g, '/').replace(/\\/g, '/');
// names unique enough to block anywhere
const ALWAYS = ['.env.vault' /* P2 K1: also covers its key file .env.vault.key */, 'wallet.enc', 'wallet.key', 'approval-pin.json', '.cockpit-token', 'spend.jsonl',
  'test-order-grants.json', 'test-orders.jsonl', 'test-orders.key']; // P2 H4: test-order grants, their log and key

// P2 H4: a shell word with a glob (approval-p*, wallet.[ek]*, {a,b}) or a Windows 8.3 short name (APPROV~1.JSO) that
// could expand to one of the names above
function globHit(cmd, inHome) {
  for (const raw of String(cmd).split(/[\s'"`=<>|;&()]+/)) {
    const seg = raw.split(/[\\/]+/).filter(Boolean).pop() ?? '';
    if (!seg) continue;
    if (/[*?[{]/.test(seg)) {
      let re = '';
      for (let i = 0; i < seg.length; i++) {
        const ch = seg[i];
        if (ch === '*') re += '.*';
        else if (ch === '?') re += '.';
        else if (ch === '[') { const j = seg.indexOf(']', i + 1); if (j < 0) { re += '\\['; continue; } re += '[' + seg.slice(i + 1, j).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']'; i = j; }
        else if (ch === '{') { const j = seg.indexOf('}', i + 1); if (j < 0) { re += '\\{'; continue; } re += '(' + seg.slice(i + 1, j).split(',').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*').replace(/\\\?/g, '.')).join('|') + ')'; i = j; }
        else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }
      let rx;
      try { rx = new RegExp(`^${re}$`, 'i'); } catch { continue; }
      const hit = ALWAYS.find((n) => rx.test(n));
      // a bare * or *.json in the user's own project is everyday work: only globs that start like a protected name, or any
      // glob in a command that names the Autopilot home
      if (hit && (inHome || seg.split(/[*?[{]/)[0].length >= 2)) return hit;
    }
    const short = /^([^~\s]{1,6})~\d+(?:\.(\w{1,3}))?$/i.exec(seg);
    if (short) {
      const hit = ALWAYS.find((n) => n.replace(/\.[^.]*$/, '').replace(/[^a-z0-9]/gi, '').toLowerCase().startsWith(short[1].replace(/[^a-z0-9]/gi, '').toLowerCase()) && short[1].length >= 2);
      if (hit) return hit;
    }
  }
  return null;
}
// names blocked when they are in the Autopilot home
const IN_HOME = ['server.json', 'config.json', 'browser-profile', 'settings.json', '.playwright-mcp']; // P2 G1 (S4): + Playwright MCP page files

export function verdict(input) {
  const s = norm(JSON.stringify(input?.tool_input ?? {}));
  const home = norm(HOME);
  const homeForms = [home, '~/.autopilot', '$home/.autopilot', '${home}/.autopilot', '%userprofile%/.autopilot', '$env:userprofile/.autopilot', '.autopilot/'];
  for (const n of ALWAYS) if (s.includes(n)) return n;
  for (const h of homeForms) for (const n of IN_HOME) if (s.includes(`${h.replace(/\/$/, '')}/${n}`)) return n;
  // the daemon's approval endpoints are for the user (cockpit, their own terminal), not for Claude's shell
  if (/(curl|invoke-webrequest|invoke-restmethod|iwr|irm|fetch|wget)[^|;&]*\/api\/(pin|tasks\/[^/\s"']+\/answer)/.test(s)) return 'the approval API';
  // P2 E3: approving a repaired learned flow is the user's decision (the flow signing keys, the thumbs-up API, the CLI)
  // Shell commands are checked whole; file tools only by the path they touch (so editing docs or this repo's code that
  // merely mentions these names stays possible).
  const shell = /^(bash|powershell)$/i.test(String(input?.tool_name ?? ''));
  const ti = input?.tool_input ?? {};
  const target = shell ? s : norm(String(ti.file_path ?? ti.path ?? ti.notebook_path ?? ''));
  if (target.includes('.autopilot-keys') || /flows-[0-9a-f]{16}\.key/.test(target)) return 'the flow signing key';
  if (shell && /\/api\/tasks\/[^/\s"']+\/verdict/.test(s)) return 'the approval API'; // any client (curl, fetch, python, ...)
  // P2 G1 (S2/S3): the PIN route and the user's answer channel (MCP prompt -> /api/hands/resolve), with any client; and
  // setting the PIN through the CLI (the user does that in their own terminal)
  // (searching for the words, e.g. grep/git in this repo, is not calling them)
  const searching = /^\s*(git|grep|rg|findstr|select-string)\b[^;|&`\n]*$/i.test(String(ti.command ?? ''));
  if (shell && !searching && /\/api\/(pin|hands\/resolve|orders\/)/.test(s)) return 'the approval API'; // P2 H4: + test-order run unlocks
  if (shell && !searching) { const g = globHit(ti.command ?? '', homeForms.some((h) => s.includes(h.replace(/\/$/, ''))) || s.includes('.autopilot')); if (g) return g; } // P2 H4: globs / short names
  if (shell && !searching && /\bpin\s+set\b/.test(s)) return 'the approval PIN';
  if (shell && /\bflows\s+(approve|reject)\b/.test(s)) return 'flow approvals'; // any launcher (autopilot, .cmd, tsx, node bin/...)
  if (shell && /\b(node|tsx|npx|deno|bun|python3?)\b[^|;&]*\b(markverified|rejectversion)\b/.test(s)) return 'flow approvals'; // inline scripts calling the store
  return null;
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', () => {
  try {
    const hit = verdict(JSON.parse(raw || '{}'));
    if (hit) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: {
        hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: `Autopilot keeps ${hit} away from the AI (passwords, cards, PIN, tokens). Use the Autopilot MCP tools and {{vault:..}}/{{card:..}} placeholders; the user manages these themselves.`,
      } }) + '\n');
    }
  } catch { /* never break a tool call on a parse error */ }
  process.exit(0);
});
