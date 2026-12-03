// P2 (B1): commands added by builder B1, registered from cli/autopilot.ts with one line.
import type { Command } from 'commander';
import { registerMcp } from './mcp.js';
import { registerInstall } from './install.js';
import { registerBrowser } from './browser.js'; // P2 C4
import { registerHandsCli } from './hands-cli.js'; // P2 C4
import { registerClip } from './clip.js'; // P2 F1
import { registerOrders } from './orders.js'; // P2 H1

export function register(program: Command) {
  registerMcp(program);
  registerInstall(program);
  registerBrowser(program); // P2 C4: autopilot browser ..., autopilot routes
  registerHandsCli(program); // P2 C4: autopilot hands ...
  registerClip(program); // P2 F1: autopilot clip
  registerOrders(program); // P2 H1: autopilot orders allow|revoke|list
}
