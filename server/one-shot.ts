// P2 K1 (WAVE-IJL S5): one closed model call for the helpers that read untrusted text (the suite judge, the statement
// splitter, the oracle check compiler). Same options everywhere: no tools, no settings, no MCP servers (not even the
// user's claude.ai connectors), a throwaway cwd and no saved session, so nothing lands in the user's Claude Code history.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanEnv } from './config.js';

export type OneShotOpts = { model?: string; maxUsd?: number; timeoutMs?: number; abort?: AbortController };
export type OneShotResult = { text: string; result?: string; costUsd?: number; model?: string };

/** The locked-down query options (exported for the test). `cwd` is a fresh temp folder the caller removes. */
export function oneShotOptions(o: OneShotOpts & { cwd: string; bin?: string }): Record<string, unknown> {
  const env = cleanEnv();
  env.ENABLE_CLAUDEAI_MCP_SERVERS = 'false';
  env.DISABLE_AUTOUPDATER = '1';
  return {
    cwd: o.cwd, env, tools: [], allowedTools: [], settingSources: [], mcpServers: {}, strictMcpConfig: true,
    maxTurns: 1, persistSession: false, permissionMode: 'default',
    ...(o.model ? { model: o.model } : {}),
    ...(o.maxUsd !== undefined ? { maxBudgetUsd: Math.max(0.05, o.maxUsd) } : {}),
    ...(o.abort ? { abortController: o.abort } : {}),
    ...(o.bin ? { pathToClaudeCodeExecutable: o.bin } : {}),
  };
}

/** One model call with the options above. Throws on SDK errors (callers decide); the temp cwd is always removed. */
export async function oneShot(prompt: string, o: OneShotOpts = {}): Promise<OneShotResult> {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const { operatorClaude } = await import('./claude-bin.js');
  const bin = operatorClaude();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-oneshot-'));
  const abort = o.abort ?? new AbortController();
  const timer = o.timeoutMs ? setTimeout(() => abort.abort(), o.timeoutMs) : null;
  const out: OneShotResult = { text: '' };
  try {
    const q = query({ prompt, options: oneShotOptions({ ...o, abort, cwd, ...(bin.path ? { bin: bin.path } : {}) }) as never });
    for await (const m of q) {
      if (m.type === 'assistant') { out.model ??= m.message.model; for (const b of m.message.content) if (b.type === 'text') out.text += b.text; }
      if (m.type === 'result') {
        const r = m as { result?: string; total_cost_usd?: number };
        if (typeof r.result === 'string') out.result = r.result;
        if (typeof r.total_cost_usd === 'number') out.costUsd = r.total_cost_usd;
      }
    }
  } finally {
    if (timer) clearTimeout(timer);
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* locked */ }
  }
  return out;
}
