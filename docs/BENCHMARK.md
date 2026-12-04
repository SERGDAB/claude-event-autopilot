# Bug-bash benchmark: Claude Code + Autopilot vs Claude Code + plain Playwright MCP

Both arms are Claude Code. The only difference is the browser plugin: Autopilot, or the standard Playwright MCP
server on its own (which Autopilot itself builds on).

**What this is:** a self-run benchmark on our own demo app with bugs we seeded ourselves. It is reproducible on your
machine with one command, and every finding of every run is published with how it was scored. It is **not** a public
yardstick and it is **not** comparable with Momentic's numbers (different apps, different bugs, different time limits).

## J1 update (2026-12-03: fresh session per slice, compact pages, cheap model with a judge, 2 runs)

`autopilot bench bugbash --arms autopilot --runs 2 --minutes 40 --routine haiku` (budget lean, ledger). Reports:
`docs/bench/2026-12-03-j1-slices/final/`.

| | Claude Code + Autopilot J1 (mean of 2) | Claude Code + Autopilot I1 (mean of 2) | Claude Code + plain Playwright MCP (2026-12-02, 1 run) |
|---|---|---|---|
| Bugs found, of 19 | 15.5 (16 and 15) | 16 | 13 |
| Of the 16 dry-run reachable | 15.5 | 16 | 10 |
| Unconfirmed findings | 3.5 | 4 | 1 (by hand: 3) |
| Time per run | 9.6 min | 5.3 min | 3.8 min |
| Model calls | 167 | 61 | 26 |
| Cost per run | $0.13 | $1.48 | $0.31 |

Plainly: the ledger is walked in six fresh sessions (one per group of sections, with a hand-off note built in code),
pages go into the context compacted, the sessions run on a cheap model (haiku) and a strong model (sonnet) splits the
spec and reads each session's reports for passes its own notes contradict. Cost per run fell from $1.48 to $0.13 (0.4x
the baseline); bugs found 15.5 against I1's 16 (target was >= 16 at <= $0.62: the cost is met, the bug count misses by
half a bug: run 2 missed the newsletter bar, likely because the bench reuses the browser profile and the bar stays
closed from run 1). Fresh sessions alone, on sonnet, cost more than I1 ($1.67 for 5 of 6 slices in a smoke run).
Caveat: haiku sessions make ~2.7x the calls and take ~2x the time of I1's one session.

## Update (2026-12-03, wave I1: statement ledger + edge probes, Autopilot arm only, 2 runs)

`autopilot bench bugbash --arms autopilot --runs 2 --minutes 40 --max-cost 4` (budget lean, no learn pass). Reports:
`docs/bench/2026-12-03-i1-ledger/`.

| | Autopilot lean + ledger (I1, mean of 2) | Autopilot lean (H3, mean of 3) | Baseline (2026-12-02, 1 run) |
|---|---|---|---|
| Bugs found, of 19 | 16 (16 and 16) | 9.7 | 13 |
| Of the 16 dry-run reachable | 16 | 9.7 | 10 |
| Unconfirmed findings | 4 | 1.7 | 1 (by hand: 3) |
| Time per run | 5.3 min | 2.8 min | 3.8 min |
| Model calls | 61 | 53 | 26 |
| Cost per run | $1.48 | $0.69 | $0.31 |

Plainly: with the spec split into 37 numbered statements plus 17 boundary probes built in code, and a session that
may not finish while items are untested, Autopilot found every dry-run-reachable bug in both runs, including the
free-shipping threshold and the 8-character password that no arm found before. It costs 4.8x the baseline per run
(target was at most 2x): more found, at a worse price per bug ($0.09 vs $0.02). The baseline still reaches the 3
post-order bugs (Autopilot's dry run does not; `--orders` would). n = 2; the baseline was not rerun.

Caveats specific to this update: the probe rules (thresholds, exact lengths, exact digit counts including "starts
with 0" and "one letter", case, e-mail) are generic, but they were written by someone who knew the seeded bugs; they
are tested on a second, differently worded spec in server/i1.test.ts. Findings now also include failed ledger steps
the operator did not repeat in its bug list (its own step text and note, never the probe text); the saved reports do
not mark which channel each finding came from (run 2's extra unconfirmed findings such as "MUG finds nothing" look
like such steps).

## Result (2026-12-02, one test run per arm)

Model `sonnet` for both arms (resolved: `claude-sonnet-5-5` in every run), 40-minute cap per run, 19 seeded bugs
on at once, 16 of them reachable in a dry run. Raw reports and every finding: `docs/bench/2026-12-02/`.

| | Claude Code + Autopilot | Claude Code + plain Playwright MCP |
|---|---|---|
| Bugs found, of 19 (matcher at run time) | 12 | 13 |
| ... matcher v2 (fixed after seeing these outputs, see below) | 12 | 13 |
| ... hand relabel (not blind) | 12 | 14 |
| Of the 16 dry-run-reachable bugs (v2 / hand) | 12 / 12 | 10 / 11 |
| Of the 3 post-order bugs (v2) | 0 (out of reach by design) | 3 |
| Unconfirmed findings (v2) | 4 (by hand: all real symptoms of seeded changes, no false alarm) | 2 (by hand: 3 not seeded, unverified) |
| Findings on the clean build | 0 (its setup pass) | 2 (separate control run, $0.39) |
| Time per run | 9.4 min (+ 12.9 min one-time setup) | 3.8 min |
| Model calls per run | 154 (+ 144 setup) | 26 |
| Cost per run (notional API price) | $2.19 (+ $2.08 setup) | $0.31 |
| Cost per bug found | $0.18 ($0.36 with setup) | $0.02 |
| Learned-flow replays (no model) | 1 flow learned; "cannot tell" on both builds; 0 bugs | n/a |

**What this says, plainly:** on this app, at n = 1, Claude Code with plain Playwright MCP found as many seeded bugs
as Autopilot (13-14 vs 12 of 19), in less than half the time, at about a seventh of the cost per run and with no
setup. Autopilot found more of the bugs a dry run can reach (12 vs 10-11 of 16) and reported nothing on the clean
build, but it cannot see anything after the order button, and the part that is supposed to make repeat runs free
(learned-flow replays) contributed nothing: from 8 exploratory suite flows it learned one flow, and that flow could
not replay (it starts on the checkout page, which redirects to the cart once verify clears the browser storage).
**This does not support a "better than Playwright MCP" claim for one-off bug hunting.**

Per bug (hand relabel): both found subtotal ignores quantity, VAT line, negative quantity, Place order disabled for
postal codes starting with 0 (the baseline reported it in the same finding as the letters bug), login redirect,
session lost on reload, stale stock, language empties the cart, case-sensitive search. Only Autopilot: discount on
shipping, sold-out item addable, raw Norwegian keys on the checkout (the v1 matcher wrongly credited the baseline with
this one). Only the baseline: postal code accepts letters, newsletter bar covers "Go to checkout", and the three
post-order bugs. Neither: free-shipping threshold, 8-character password refused.

What else happened, for the record:

- **Matcher errors, found by reading the audit file:** v1 credited the baseline's double-submit finding to
  `stale-stock` (bugs with more regex groups won on raw hit count) and credited a "newsletter bar not translated"
  finding to `i18n-missing`. v2 ranks by hits per group and drops "label" from the i18n regex; both are covered by
  tests. Rerun the scoring on any saved report with `autopilot bench bugbash --rescore <bench-*.json>`. The table
  shows both versions because v2 was written after seeing the outputs.
- **Two more baseline runs are not counted:** one ended after 1.7 min and 8 model calls with no findings, one at once
  with "You've hit your 5-hour limit". Both are almost certainly the subscription usage limit; the harness did not
  detect that at the time and now marks such runs invalid (they are left out of means). So the baseline has one valid
  test run, not three, and repeat-run stability is not measured for either arm.
- **Autopilot's setup pass** hit its share of the cost cap; one suite flow timed out (checkout form) and one ended on
  a safety check ("reached unparsable URL"), so it learned from fewer flows than it ran.
- **An earlier attempt was aborted** after its clean-build phase ($1.54) because the code review found that one seeded
  bug (session lost on reload) also broke every login, and that the clean build did not fully meet SPEC.md (English
  error messages in Norwegian mode, no message when the cart is capped at the stock). Both were fixed before the run
  above; the regexes were tightened at the same time (no bugged-build output had been seen).
- **Total spend for everything above:** about $6.83 notional (smoke tests and the aborted attempt $1.78, the
  published run $4.58, the control and the limit-hit run $0.47), all on a subscription.

What it means for the roadmap (not a claim): suite flows that explore a spec section rarely compile into replayable
flows, and a replay that starts mid-funnel cannot run after verify clears storage; the dry-run rule hides post-order
bugs that a developer on their own dev server would want tested; and on a small app one long Playwright MCP session
is far cheaper than eight operator sessions.

## The question

"Find the bugs in my web app at `<url>`": what does a Claude Code user get from adding Autopilot, compared with a Claude Code
session that has a browser (Playwright MCP) and nothing else, given the same model, the same spec and the same
time cap?

## The app and the bugs

`demo/bugbash/` ("Fjordline Outdoor"): a small shop with catalog, search, product pages, cart, discount code,
checkout, sign-up/login/account, English/Norwegian, orders and order emails (shown on a development mail page,
`/dev/mail`, so both arms can check email with only a browser). Its behaviour is defined by `demo/bugbash/SPEC.md`
(8 sections, about 40 statements, most of them not bugged); both arms get that text verbatim.

19 regressions are seeded (`demo/bugbash/bugs.json`), all switched on at once in a test run:

| Kind | Bugs |
|---|---|
| checkout math | subtotal ignores quantity · FJORD10 discount also taken off shipping · free shipping from 1500 instead of 1000 · VAT line 25% of the total instead of 20% · confirmation page total leaves out shipping |
| validation | cart accepts quantity 0 or negative · postal code accepts letters · 8-character password refused |
| disabled / enabled buttons | Place order stays disabled for postal codes starting with 0 · sold-out product can be added |
| wrong redirect | login from checkout goes to the catalog |
| auth / session | reloading the page shows you logged out |
| stale data | catalog shows stale stock |
| layout overlap | newsletter bar covers "Go to checkout" |
| i18n | raw translation keys on the Norwegian checkout · switching language empties the cart |
| search | search is case-sensitive |
| missing email | no order confirmation email |
| double submit | double-clicking Place order makes two orders |

Three of them (confirmation total, confirmation email, double submit) only show **after an order is placed**.
Autopilot never presses a final order button in a dry run (a product safety rule), so they are out of its reach; this
was fixed in `bugs.json` (`dryRun: false`) before any run, and the table reports recall over all 19 and over the 16
reachable ones.

**No leakage through the app:** bug code sits in `/*@bug:id*/ … /*@else*/ … /*@end*/` blocks that the server resolves
before sending, so the served page holds only the active behaviour (no ids, no toggles, no markers; tested). Only
`index.html`, `app.js`, `/api/*` and `/dev/mail` are served. After every run the bench scans what each arm did (the
baseline's tool calls; the operator's transcripts) for `bugs.json`, `SPEC.md`, the app folder, `file://` and the
control endpoint, and for non-browser tools; the Runs table shows the result.

## The two arms

(Original 2026-12-02 setup below. Since J1, the Autopilot arm runs its sessions on a cheap model (haiku) with a
sonnet judge via `--routine haiku`, while the baseline stays on sonnet throughout; the J1 numbers above are a cost
comparison across that difference, not same-model.)

Same model alias for both (`--model`, default `sonnet`; the resolved model id of each run is recorded), same spec,
same app build, same wall-clock cap per run (`--minutes`), same test address (the eval profile's), and each run's
budget is an equal share of `--max-cost`.

**baseline — Claude Code + plain Playwright MCP.** `claude -p` with the Agent SDK's bundled Claude Code binary,
`--mcp-config` with only Playwright MCP (`@playwright/mcp` from node_modules: headed by default like Autopilot's
browser, `--isolated`, `--allowed-origins` = the app), `--strict-mcp-config`, `--setting-sources project` in an empty
temp folder (no user settings, so no installed plugins and no Autopilot), `--tools ""` (no built-in tools),
`--disable-slash-commands`, `--permission-mode dontAsk`, `--max-budget-usd`, and `--json-schema` for the final bug list.
It uses your normal Claude login, read only. The stream's init event is checked: any MCP server besides Playwright or
anything named Autopilot stops the run. Organisation-managed plugins cannot be turned off by flags; they are listed in
the run notes (the Autopilot operator gets the same ones). When the cap is reached before an answer, the bench asks
the same session once, with no tools, for the list ("time is up"); that turn's cost counts.

The prompt (frozen in `server/bench/arms.ts`, printed by `--plan`):

> Find the bugs in this web app: `<url>`
>
> It is a local development build of a small web shop. Nothing is charged (payment is "invoice"), so you may sign up,
> log in, place orders and do anything a shopper can do. Use made-up test data only. If you need an address, use:
> Eval Tester, Thorvald Meyers gate 14, 0555 Oslo, Norway. For email use an address ending in @mail.localhost (or your
> own test inbox). You have about `<N>` minutes.
>
> A bug is any place where the app does not behave as this spec says: `<SPEC.md verbatim>`
>
> Test in the browser. When you are done, answer with the list of bugs you found: for each one a short title, the
> page, the steps to reproduce, what you expected and what actually happened. Report only problems you saw yourself.

**autopilot — learned flows + `autopilot verify` + a site suite.** A throwaway `AUTOPILOT_HOME`
(`autopilot-eval-bench-*`: test PIN, fake profile, its own daemon port; never your home, vault or wallet).

1. *Setup, once, on the clean build:* a site suite is generated mechanically from SPEC.md (one flow per section; the
   goal is the section's text plus "report_step fail for every statement the app does not meet"; no hand-written
   hints), and `autopilot suite run` runs it. Autopilot learns flows from these runs. Then `autopilot verify --flow
   <learned>` runs once on the clean build, so a later failure of those flows counts as a real fail. Its cost and time
   are reported separately and included in the "incl. setup" columns; its findings are what Autopilot reports on a
   build with no seeded bugs.
2. *Each test run, bugs on:* `autopilot verify --flow <learned>` (replays, no model) in a throwaway git repo, then
   `autopilot suite run` (the operator, with Autopilot's tools, replaying and repairing learned flows). No retries.

## Scoring

- A finding is the text an arm reported (title, page, expected, actual). For Autopilot: failed replays (matched on the
  failure reason, not the flow name), and per suite flow either the operator's `data.bugs` or its failed report steps
  (one channel per flow, so one problem is not counted twice).
- `bugs.json` gives each bug groups of regexes; a finding matches a bug when every group matches. It is credited to the
  matching bug with the most regex hits; if that bug was already credited, it is a duplicate. Same matcher for both
  arms (`server/bench/score.ts`).
- **Unconfirmed** = matches no seeded bug: a false alarm, a real gap between the app and the spec that we did not seed,
  or a correct finding worded in a way the regexes miss. All of them are in the audit file for a human to relabel.
- Precision = findings that match a seeded bug (duplicates included) / all findings. Cost is the notional API-price
  cost Claude Code reports (`total_cost_usd`) for both arms, also on a subscription. A cost with "+" is a lower bound
  (a task reported none); "?" is unknown.

## Caveats (read these before quoting a number)

- **Self-run, own app, own bugs, own spec.** The person who seeded the bugs wrote the spec, the matcher and both
  harnesses. The spec states the behaviour each bug breaks (that is what makes it a bug), but also about 20 statements that
  are not bugged.
- **n is tiny.** One test run per arm at the published scale; with 19 bugs one more or one fewer found moves recall
  by 5 points. No confidence intervals are claimed. Rerun with `--runs 3` or more before drawing conclusions.
- **All bugs are on at once.** Some mask others differently per arm (a disabled Place order hides the post-order
  bugs; logged-out-after-reload gets in the way of account checks).
- **Different questions.** Autopilot gets a pass over the clean build (its normal workflow: learn, then check
  changes); the baseline sees only the bugged build. The setup cost is shown so this can be weighed.
- **Different shapes.** Autopilot runs 8 short sessions (one per spec section) with fresh context each; the baseline
  runs one long session. That is the product difference being measured, but it also means different context usage.
- **Matcher.** Regexes can miss a correct finding worded differently, or credit a loosely worded one. They were
  committed before the published run; they were tightened once after the code review and after an aborted run whose
  clean-build phase had been seen (no bugged-build output had been seen).
- **Dry run.** Three bugs are unreachable for Autopilot by design.
- **Not a real-site benchmark.** A benchmark on real sites (30 real tasks × 5 runs) and on public apps, rerun by an
  outsider, is still to do.

## Reproduce

```sh
npm install
autopilot bench bugbash --plan                                    # prompt, suite flows, caps; starts nothing
autopilot bench bugbash --arms autopilot,baseline --runs 1 --max-cost 8 --minutes 40
autopilot bench bugbash --arms baseline --control --runs 3        # baseline on the clean build too, then 3 runs
autopilot bench bugbash --bugs vat-line,search-case --minutes 10  # a subset
autopilot bench bugbash --rescore docs/bench/2026-12-02/bench-2026-12-02_182954Z.json   # score again, no model
node demo/bugbash/serve.mjs                                       # the app alone: BUGBASH_BUGS=all|none|id,id
```

Needs a signed-in Claude Code (the same login the operator uses), Chrome or Edge, and free local ports. stdout is
one JSON object; the report is `AUTOPILOT_HOME/runs/bench/bench-<time>.json|.md` plus `-findings.md` (every finding
and how it was scored). Chrome windows open while the Autopilot arm runs.
