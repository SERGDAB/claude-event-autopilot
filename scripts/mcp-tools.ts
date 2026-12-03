// P2 M2: writes plugin/bin/tools.json, the MCP server's own tool list and instructions as a client sees them once the
// daemon is up (built-in tools plus the daemon's extras such as flow_run). The launcher (plugin/bin/autopilot-mcp.mjs)
// serves it at once while the TypeScript server loads: Codex sends its first model request about 1.6 s after starting
// the server and never refreshes tools within a turn.
//   npx tsx scripts/mcp-tools.ts           write it
//   npx tsx scripts/mcp-tools.ts --check   exit 1 when it is stale (server/m2.test.ts runs this)
// Runs a throwaway daemon in a temp AUTOPILOT_HOME (no browser, no network).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'plugin', 'bin', 'tools.json');

export async function liveToolList(): Promise<{ instructions: string; tools: unknown[] }> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-tools-'));
  process.env.AUTOPILOT_HOME = home;
  process.env.AUTOPILOT_NO_OPEN = '1';
  delete process.env.CLAUDE_PROJECT_DIR;
  const { createAutopilotMcp, MCP_INSTRUCTIONS } = await import('../cli/mcp.js');
  const { stopServer } = await import('../cli/daemon.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { ToolListChangedNotificationSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const { server } = createAutopilotMcp();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'mcp-tools', version: '1.0.0' });
  const changed = new Promise<void>((resolve) => client.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve()));
  await client.connect(b);
  try {
    await Promise.race([changed, new Promise((_r, rej) => setTimeout(() => rej(new Error('the daemon extras did not arrive within 60 s')), 60_000))]);
    const { tools } = await client.listTools();
    return { instructions: MCP_INSTRUCTIONS, tools };
  } finally {
    await client.close().catch(() => {});
    await stopServer({ force: true }).catch(() => {});
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* a file may still be locked on Windows */ }
  }
}

export const render = (j: { instructions: string; tools: unknown[] }) => `${JSON.stringify(j, null, 1)}\n`;

// P2 Q2: compare real paths: on macOS /var is a symlink to /private/var, so a plain compare missed when run from a temp
// folder and the script silently did nothing (exit 0, no output; found by CI on macOS)
const realOrSame = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && realOrSame(process.argv[1]) === realOrSame(fileURLToPath(import.meta.url))) {
  const next = render(await liveToolList());
  if (process.argv.includes('--check')) {
    const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n') : '';
    if (cur !== next) { console.error(`${path.relative(ROOT, OUT)} is stale: run npx tsx scripts/mcp-tools.ts`); process.exit(1); }
    console.log('tools.json is current');
  } else {
    fs.writeFileSync(OUT, next);
    console.log(`wrote ${path.relative(ROOT, OUT)} (${(JSON.parse(next) as { tools: unknown[] }).tools.length} tools)`);
  }
  process.exit(0);
}
