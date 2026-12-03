// Autopilot server entry: `npx tsx server/index.ts`. The daemon itself is server/main.ts.
// P2 C1: boot (logs, single-instance lock, home migrations, crash handlers) must finish BEFORE any other module is
// evaluated. Static imports would all be evaluated first (boot.ts awaits at top level), so both are dynamic imports.
await import('./boot.js');
await import('./main.js');
