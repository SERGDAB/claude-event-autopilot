// Spike: can Node drive Claude + a real browser through the Agent SDK?
// Usage:  SPIKE_PATH=A npm run spike   (Claude in Chrome)
//         SPIKE_PATH=B npm run spike   (Playwright MCP)
// Optional: HOLD_MS=120000 to test that an in-process tool can block for minutes.
//
// Checks:
//  1. canUseTool fires for browser tool calls
//  2. an in-process tool (createSdkMcpServer + tool) can block awaiting a promise
//  3. browser tool results with a screenshot (image block) show up in the message stream
import { query, createSdkMcpServer, tool, type SDKUserMessage, type Options } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

const PATH = (process.env.SPIKE_PATH ?? 'A').toUpperCase();
const HOLD_MS = Number(process.env.HOLD_MS ?? 20_000);
const t0 = Date.now();
const ts = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;
const log = (...a: unknown[]) => console.log(ts(), ...a);

const results = {
  canUseToolBrowser: [] as string[],
  canUseToolAll: [] as string[],
  holdMs: 0,
  imageBlocks: 0,
  browserTools: new Set<string>(),
  title: '' as string,
};

// Classify by input/name pattern, never hardcoded names (plan 4.1).
const isBrowser = (name: string, input: Record<string, unknown>) =>
  'url' in input || /browser|chrome|navigate|screenshot|tabs_|page|click/i.test(name);

const internal = createSdkMcpServer({
  name: 'ap',
  version: '0.0.1',
  alwaysLoad: true,
  tools: [
    tool('hold', 'Blocks until the host releases it (simulates waiting for a human approval). Call it exactly once when asked.', { reason: z.string() }, async ({ reason }) => {
      log(`[hold] start (${reason}), releasing in ${HOLD_MS} ms`);
      const s = Date.now();
      await new Promise((r) => setTimeout(r, HOLD_MS));
      results.holdMs = Date.now() - s;
      log(`[hold] released after ${results.holdMs} ms`);
      return { content: [{ type: 'text', text: `approved after ${results.holdMs} ms` }] };
    }),
    tool('finish_task', 'Report the final result.', { title: z.string() }, async ({ title }) => {
      results.title = title;
      return { content: [{ type: 'text', text: 'ok' }] };
    }),
  ],
});

const browserServers: Options['mcpServers'] =
  PATH === 'B' ? { playwright: { command: 'npx', args: ['@playwright/mcp@latest'] } } : {};

const extraArgs: Options['extraArgs'] = PATH === 'A' ? { chrome: null } : {};

const env = { ...process.env };
// When launched from inside Claude Code (or its desktop app), the parent's CLAUDE_* / ANTHROPIC_* vars
// (ANTHROPIC_BASE_URL, CLAUDECODE, host-auth flags...) leak into the child and it reports "Not logged in".
// Strip them so the child uses the user's own /login from the keychain.
for (const k of Object.keys(env)) if (/^(CLAUDE|ANTHROPIC)/.test(k) && !(k === 'ANTHROPIC_API_KEY' && PATH === 'B')) delete env[k];
if (PATH === 'A') delete env.ANTHROPIC_API_KEY; // Chrome integration needs a claude.ai login, not an API key

let release!: () => void;
const done = new Promise<void>((r) => (release = r));
async function* input(): AsyncIterable<SDKUserMessage> {
  yield {
    type: 'user',
    parent_tool_use_id: null,
    session_id: '',
    message: {
      role: 'user',
      content:
        'Spike test. 1) Using the browser tools, open https://example.com and take a screenshot of the page. ' +
        '2) Call mcp__ap__hold once with reason "approval test" and wait for it. ' +
        '3) Call mcp__ap__finish_task with the page title. Do nothing else.',
    },
  };
  await done; // keep the streaming input open until the result arrives
}

const q = query({
  prompt: input(),
  options: {
    cwd: process.cwd(),
    env,
    extraArgs,
    mcpServers: { ap: internal, ...browserServers },
    permissionMode: 'default',
    disallowedTools: ['WebFetch', 'WebSearch'], // otherwise the model skips the browser (seen on path A)
    settingSources: [],
    includePartialMessages: false,
    canUseTool: async (name, toolInput) => {
      results.canUseToolAll.push(name);
      if (isBrowser(name, toolInput)) {
        results.canUseToolBrowser.push(name);
        results.browserTools.add(name);
      }
      log(`[canUseTool] ${name} ${JSON.stringify(toolInput).slice(0, 120)}`);
      return { behavior: 'allow', updatedInput: toolInput };
    },
    stderr: (d: string) => process.env.SPIKE_DEBUG && process.stderr.write(d),
  },
});

const timeout = setTimeout(() => { log('TIMEOUT'); q.interrupt().catch(() => {}); release(); }, 5 * 60_000);

for await (const m of q) {
  if (m.type === 'system' && m.subtype === 'init') {
    const tools = (m as any).tools as string[];
    log('[init] model', (m as any).model, 'auth', (m as any).apiKeySource,
      '\n  mcp:', JSON.stringify((m as any).mcp_servers),
      '\n  browser-ish tools:', tools.filter((t) => /chrome|playwright|browser/i.test(t)).join(', ') || '(none)');
  } else if (m.type === 'assistant') {
    for (const b of m.message.content as any[]) {
      if (b.type === 'text') log('[assistant]', b.text.slice(0, 300));
      if (b.type === 'tool_use') log('[tool_use]', b.name, JSON.stringify(b.input).slice(0, 150));
    }
  } else if (m.type === 'user') {
    const content = (m.message as any).content;
    if (Array.isArray(content)) for (const b of content) {
      if (b.type !== 'tool_result') continue;
      const inner = Array.isArray(b.content) ? b.content : [];
      const imgs = inner.filter((c: any) => c.type === 'image');
      results.imageBlocks += imgs.length;
      const txt = inner.filter((c: any) => c.type === 'text').map((c: any) => c.text).join(' ') || (typeof b.content === 'string' ? b.content : '');
      log('[tool_result]', b.is_error ? 'ERROR' : 'ok', imgs.length ? `${imgs.length} image(s) ${imgs[0].source?.media_type} ${imgs[0].source?.data?.length ?? 0}b64` : '', txt.slice(0, 160));
    }
  } else if (m.type === 'result') {
    log('[result]', m.subtype, (m as any).result?.slice?.(0, 200) ?? '', 'cost $', (m as any).total_cost_usd);
    if ((m as any).permission_denials?.length) log('[denials]', JSON.stringify((m as any).permission_denials));
    break;
  }
}
clearTimeout(timeout);
release();

console.log('\n=== SPIKE SUMMARY (path ' + PATH + ') ===');
console.log(JSON.stringify({
  title: results.title,
  canUseToolFiresForBrowser: results.canUseToolBrowser.length > 0,
  browserTools: [...results.browserTools],
  canUseToolCalls: results.canUseToolAll,
  holdBlockedMs: results.holdMs,
  screenshotImageBlocksInStream: results.imageBlocks,
}, null, 2));
process.exit(0);
