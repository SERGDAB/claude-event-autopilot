---
name: try
description: Try Autopilot in one minute on its bundled demo shop (no card, no login, no setup) - runs the same small task twice and shows what replay saves. /autopilot:try
disable-model-invocation: true
allowed-tools: mcp__plugin_autopilot_autopilot__autopilot_setup_status, mcp__plugin_autopilot_autopilot__autopilot_demo, mcp__plugin_autopilot_autopilot__hands_start, mcp__plugin_autopilot_autopilot__browser_navigate, mcp__plugin_autopilot_autopilot__browser_snapshot, mcp__plugin_autopilot_autopilot__browser_find, mcp__plugin_autopilot_autopilot__browser_act, mcp__plugin_autopilot_autopilot__flow_run, mcp__plugin_autopilot_autopilot__hands_finish, mcp__plugin_autopilot_autopilot__autopilot_wait
---

Show the user what Autopilot does, on its own local demo shop (fake products and payments; nothing real happens).
Keep your own messages short: one line per step. Do not time anything yourself and use no shell commands: each
`hands_finish` reply has a line "This run: N s, N Autopilot calls", which is what you report.

0. If only `autopilot_setup_status` exists, Autopilot is still installing (first run): call it (it waits and reports
   progress), tell the user the progress line, and repeat until it says ready.
1. Call `autopilot_demo`. Use the `nordic-mugs` URL it returns as SHOP below.
2. **Run 1 (Claude drives):** `hands_start` with goal "Add one Fjord Blue Mug to the cart on SHOP and report the cart
   count." and site `nordic-mugs.localhost`. Then `browser_navigate(SHOP)`, `browser_snapshot`, `browser_act` click on
   the button "Add Fjord Blue Mug to cart", `browser_find("Cart")` to read the count, and `hands_finish` with the count.
   Autopilot learns the steps from this run. If `hands_start` already returns `knownFlow` here (the user tried before),
   still do run 1 by hand as written, so the two runs can be compared.
3. **Run 2 (replay):** `hands_start` with exactly the same goal and site. Its reply has `knownFlow`: call `flow_run`
   with the arguments it names (do not take a snapshot first), then `hands_finish`. Its reply ends with a line
   "saved by replay: ...".
4. Print this table with the numbers from the two "This run" lines:

   | | time | calls | how |
   |---|---|---|---|
   | Run 1 | N s | N | Claude drove the browser step by step |
   | Run 2 | N s | N | replayed the learned flow (N/N steps) |

   Then the "saved by replay" line from step 3 word for word, and one sentence: "Next: try it on your own app, e.g.
   *use autopilot to test sign-up on http://localhost:3000*."

If a step fails, say which one and what the tool returned, in one line. Never type real personal data on the demo shop.
