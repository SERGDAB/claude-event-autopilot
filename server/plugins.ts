// P2 (Phase 0): builder modules, imported once from server/index.ts after startup wiring.
// One import line per builder (each module calls registerHooks() from server/hooks.ts at import time).
// Keep this file to import lines only, so parallel builders merge without conflicts.
//
import './learn/index.js';      // B2: learn and replay
import './evidence.js';         // B3: evidence, read_product, bot walls, screencast gate (P2 B3)
import './outcomes.js';         // B4: outcome log (runs/outcomes.jsonl)

import './hands.js'; // B1: hands mode (Claude Code drives the gated browser)
import './c4.js'; // P2 C4: real Chrome, site routes (probe and log), hostile sites, pacing
import './data/trajectory.js'; // C2 (M4): trajectory recorder (AUTOPILOT_HOME/data, docs/DATA.md)
import './suites/routes.js'; // C3: site suites (GET /api/suites for the cockpit)
import './demo.js'; // D1: demo shops on demand (/autopilot:try)
import './verify/runner.js'; // P2 E1: autopilot verify (learned-flow replay with no model)
import './clip-tap.js'; // P2 F1: read-only frame tap for autopilot clip (AUTOPILOT_CLIP_TAP=1 only)
import './test-orders-hooks.js'; // P2 H1: test orders on the developer's own granted origin

export {};
import './oracles.js'; // P2 I2: passive oracles + spec checks on every browser action (runs/<task>/oracles.jsonl)
import './learn/request-tier.js'; // P2 S2: request-tier reads (autopilot read, /api/read, the read-ui runner)
