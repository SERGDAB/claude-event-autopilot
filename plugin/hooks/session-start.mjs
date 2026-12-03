#!/usr/bin/env node
// P2 (B1, D1): SessionStart hook of the Autopilot plugin. Silent when the runtime is ready. Otherwise it prints JSON
// (https://code.claude.com/docs/en/hooks): `systemMessage` is shown to the user in the terminal (install progress with
// an ETA, or the one-line fix after a failed install) and `additionalContext` tells Claude what to do meanwhile.
// It installs nothing itself: the plugin's MCP server starts with the session and runs the install (a process started
// from a hook can be killed with the hook, which left a dead install lock in the first real-session test).
// Fast (reads a few files); never fails the session.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDir, depsIn, describe, isLive, readStatus } from '../bin/bootstrap-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function message(now = Date.now()) {
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 20 || (maj === 20 && min < 6)) {
    const t = `Autopilot needs Node.js 20.6 or newer (this computer has ${process.versions.node}). Fix: install Node.js 20+ from https://nodejs.org, then restart Claude Code.`;
    return { user: t, claude: `${t} Until then the Autopilot tools cannot start; tell the user.` };
  }
  if (depsIn(ROOT)) return welcome();
  const st = readStatus(dataDir());
  if (st?.phase === 'failed') {
    return {
      user: `Autopilot: the last runtime install failed (${String(st.error ?? '').slice(0, 160)}). Retrying now. If it fails again: ${st.fix}`,
      claude: `Autopilot's runtime install failed last time and is being retried by its MCP server. For a web task, call autopilot_setup_status (it waits and reports progress). Fix line for the user if it fails again: ${st.fix}`,
    };
  }
  const line = isLive(st, now) ? describe(st, now) : 'installing its runtime (first run, about 1 minute)';
  return {
    user: `Autopilot: ${line}. You can keep working; its tools appear by themselves when ready.`,
    claude: `Autopilot plugin: first run, ${line}. Until it is ready its MCP server offers only autopilot_setup_status, which waits up to 40 s and reports progress; for a web task, call it (repeat until it says ready) and tell the user the progress line, then continue with the full tools (hands_start, browser_*, hands_finish), which appear by themselves.`,
  };
}

// P2 L1: the first session after the runtime is ready gets one welcome line (what to type first), then never again.
export const WELCOME_MARKER = 'welcomed';
function welcome(data = dataDir()) {
  try { if (fs.existsSync(path.join(data, WELCOME_MARKER))) return null; } catch { return null; }
  return {
    user: 'Autopilot is ready. Type /autopilot:try for a 1-minute demo, or /autopilot:help for what you can say.',
    claude: 'The Autopilot browser plugin is installed and ready. If the user asks what it does or how to start, suggest /autopilot:try (1-minute demo) and /autopilot:help.',
    markDone: () => { try { fs.mkdirSync(data, { recursive: true }); fs.writeFileSync(path.join(data, WELCOME_MARKER), new Date().toISOString()); } catch { /* shown again next time */ } },
  };
}

// Run directly? Compare real paths: on macOS /var is a symlink to /private/var (and home folders can be links), so a
// plain string compare missed and the hook printed nothing (found by CI on macOS).
const realOrSame = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && realOrSame(process.argv[1]) === realOrSame(fileURLToPath(import.meta.url))) {
  try {
    const m = message();
    if (m) process.stdout.write(JSON.stringify({ systemMessage: m.user, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: m.claude } }) + '\n');
    m?.markDone?.(); // P2 L1: the welcome is shown once
  } catch { /* never block the session */ }
  process.exit(0);
}
