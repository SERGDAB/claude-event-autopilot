// P2 (B1): `autopilot mcp`: the stdio MCP server (cli/mcp.ts). Nothing but the protocol may reach stdout, so every error
// is caught here and written to stderr (the CLI's catch-all would print JSON to stdout).
import type { Command } from 'commander';

export function registerMcp(program: Command) {
  program.command('mcp')
    .description('run the Autopilot MCP server on stdio (used by the Claude Code plugin, Codex and Cursor)')
    .action(async () => {
      try {
        const { runStdio } = await import('../mcp.js');
        await runStdio();
        await new Promise(() => {}); // serve until stdin closes (startMcp exits the process)
      } catch (e) {
        process.stderr.write(`[autopilot mcp] ${(e as Error)?.stack ?? e}\n`);
        process.exit(1);
      }
    });
}
