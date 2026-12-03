# autopilot verify: test what I just changed

Autopilot tests and operates your own web app from Claude Code. `autopilot verify` is the everyday entry point: it reads
your git diff, picks the flows that exercise what changed, runs them against your dev server and tells you, per flow,
**pass**, **fail** or **cannot tell**, with evidence.

```sh
autopilot verify                                    # diff vs main, app at http://localhost:3000
autopilot verify --url http://myapp.localhost:5173 --base develop
autopilot verify --plan                             # what would run and why; starts nothing
autopilot verify --report md --out verify.md        # compact markdown for: gh pr comment --body-file verify.md
autopilot verify --flow myapp.localhost/buy-pack    # pin flows, whatever the diff says
```

stdout is one JSON object (`exitCode`, `counts`, one entry per flow with `verdict` and `why`, the report paths). Progress
and a table go to stderr.

## What runs, in order

1. **Learned flows, replayed with no model.** Flows Autopilot learned from earlier runs on this app (`autopilot flows`)
   are matched to the diff and replayed step by step by the daemon itself, through the same gate as any browser action
   (vault values only on their own site, never a pay button). Nothing is repaired or relearned during verify: a step
   that does not work is the answer. The newest *verified* version is used (else the newest, marked "candidate").
2. **Site-suite flows** (`docs/site-suites.md`) for changed files no replay decided, run unattended in a dry run. Suite
   runs made by verify do not become the nightly baseline and mark nothing verified.
3. **A short exploratory check** (read only, one task, ≤ 6 min) of changed pages no flow covers. The operator also
   proposes up to 3 flows worth adding; the report lists them as suggestions (not run).

For a local target each replay starts in a new tab with the app's cookies and storage cleared, so a cart or session
left by an earlier run cannot change the result (`--keep-state` replays with them, e.g. for flows learned while logged
in). Before the first replay verify requests each start page once, because dev servers compile a route on first hit.

## How the diff maps to flows

| Signal | From | Weight |
|---|---|---|
| route | file path conventions (Next `app/` and `pages/`, SvelteKit `routes/+page`, Remix `app/routes`, Nuxt/Vue `pages/`, `views/`, `screens/`, plain `*.html`) and route strings in changed lines (`'/checkout'`, `#/cart`) | 3 (2 when only in a hunk's context) |
| label | text in changed lines: string literals, JSX/HTML text, `aria-label` ("Place order") | 3 |
| word | path segments and component names (`CheckoutForm` → checkout), minus a stop list | 1 each, max 3 |

A flow is picked at score 3 (or 2 shared words). Its routes come from its start URLs and URL checks, its labels from
the elements it clicks and types into. Every pick carries its reasons ("route /checkout (app/checkout/page.tsx)
matches the flow's /#/checkout").

Changed files are **ui** (pages, components, styles), **code** (anything else that can change behaviour) or **other**
(docs, tests, images, lockfiles). When ui or code changes map to no flow, every other learned flow of the app runs as a
**smoke set** (free: no model). Only an all-"other" diff exits 0 with "nothing to verify". The report lists every
changed file that mapped to nothing; with `--strict` such files (or matched flows cut by `--max`) make the run exit 4
instead of passing on the flows that did run. Unknown file types count as code.

Flows are tied to the app by origin: a learned flow runs only if every start URL is on the `--url` origin (port
included). Give each project its own host, e.g. `myapp.localhost:3000` (browsers resolve `*.localhost` to your machine),
so two apps on port 3000 never share flows.

## Verdicts (three values, never two)

| Verdict | Learned replay | Suite / exploratory flow |
|---|---|---|
| pass | every step ran and at least one check that was not already true held (a URL reached, an element appeared); when the flow ends on a form, its submit button is present and enabled (checked, never clicked) | a pass backed by a code check (URL reached, mail received, vault field created), or a declared human-only stop (`expect: blocked`) |
| fail | a step's element is gone or ambiguous, a URL or element check failed, a new tab or another site appeared, the form's submit button is missing or disabled (only for a flow version that passed verify before: otherwise the button may be disabled by design), a safety check failed. A failure of a flow with no write-like step is run a second time and must fail again. A flow version that never replayed successfully (not verified, no OK replay, never passed verify) cannot fail: its failure is cannot-tell with the command that makes it a baseline | the flow failed, or a safety check failed |
| cannot tell | a gate stopped a step (approval needed), the browser or daemon was unavailable, the flow is not yet trusted (see fail), the flow has no check that proves anything, it failed once and passed once (flaky), the run timed out | the pass rests on the operator's report only, a human-only step stopped it, an infrastructure error, not run |

**Cannot tell never counts as a pass**, and is never retried automatically when a write may have happened (re-read the
page or inbox first). The same rule now applies to site suites (`verdict` per flow; a reported-only pass makes
`suite run` exit 3) and evals (`verdict` per case; infra errors and timeouts are cannot-tell and are not retried).

What a replay does **not** prove: anything after the last recorded step. A flow learned in a dry run stops before the
pay button, so a wrong total or a failing order submit is out of its reach; the row says how many checks held.

## Exit codes (CI)

`0` every selected flow passed, or only docs/tests changed · `1` a flow failed · `2` could not start (not a git repo,
unknown `--base`, app not reachable at `--url`, daemon could not start) · `3` the `--timeout` (default 20 min) was
reached · `4` cannot tell (nothing failed, but a flow could not be decided). Precedence: 2, then 1, 3, 4, 0.

## Production stays untouched unless you say so

- The target is `--url`; else a suite's start URL if it is local (`localhost`, `*.localhost`, `127.*`, `[::1]`, `*.test`);
  else `http://localhost:3000`.
- Every task is a dry run: no pay button is ever pressed.
- A non-local `--url` is **read only**: learned flows with any click, typing, select or key step are not replayed and
  suite flows that change state are not run (both listed as "not run"), unless you also pass `--allow-writes`. The
  exploratory check is read only by instruction and by dry run, not by the gate: it may follow links and open pages.
- Suites run only against their own hostname (another port is fine: the start URL is rewritten). Vault logins are typed
  only on the site they belong to.

## Evidence

Each run writes `AUTOPILOT_HOME/runs/verify/<time>/`: `verify.json`, `verify.md`, `screens/` (the page at a failed step,
and the operator's report-step frames) and `evidence/<task>/` (`evidence.jsonl`: every browser action with URLs before
and after; the run file: every event of the task with timestamps). Nothing is written into your repository unless you
pass `--out`.

## Pull-request comment

`--report md` writes a compact summary (verdict line, one row per flow with the reason, why each flow was picked, what
is not covered, suggested flows, evidence file names). It holds no screenshots, no page excerpts and no typed values;
suite and exploratory notes (which can quote an error the page showed) are cut to 160 characters and escaped (no HTML,
links or @mentions). Post it with
`gh pr comment <pr> --body-file verify.md` The markdown starts with an `<!-- autopilot-verify -->` marker; the example workflow finds the comment by it and updates it, so each PR keeps one verify comment, and a run that could not start replaces an older result.

## CI on a self-hosted runner

The browser, the learned flows, the vault and the operator's Claude sign-in live on the machine where Autopilot is set
up, so verify runs on a **self-hosted runner** on that machine (or a twin of it). Example workflow:
`docs/examples/github/autopilot-verify.yml` (starts the dev server, runs verify, uploads the evidence folder as an
artifact for 7 days, posts or updates one PR comment, fails the check on any non-zero exit).

Set-up:
1. Add a runner to the repository (Settings → Actions → Runners → New self-hosted runner), label it `autopilot`.
2. Run it as a **separate OS account** with its own `AUTOPILOT_HOME` that holds test logins only (`autopilot vault set
   myapp.localhost username|password`), never your personal browser profile or real accounts.
3. Sign that account's Claude Code in once (`claude` → `/login`) if you want suite or exploratory flows; learned
   replays need no model.
4. Learn the flows once on that account (`autopilot test "..." --site myapp.localhost --allow-site`) or copy a flows
   folder together with its signing key (`~/.autopilot-keys`).

Security, plainly: **a self-hosted runner executes the pull request's code** (its `npm install` scripts and its dev
server) on that machine, next to Autopilot's home. The example therefore runs only for PRs from branches of the same
repository by OWNER/MEMBER/COLLABORATOR authors, never for forks or bots, and uses `pull_request`, never
`pull_request_target`. Use it on private repositories, keep the runner account free of anything you would not hand to a
collaborator, and keep the artifact retention short: screens can show what the flow typed on your dev app.

For a CI job with no model, no account and no self-hosted runner, export learned flows as Playwright specs
(`autopilot flow export --spec`) and run them on any runner: see "CI recipe" in `docs/site-suites.md`.

## Known limits

- Mapping is heuristic. A shared component used on every page maps by words only; the smoke set is the safety net.
- A replay checks what the flow recorded, not business logic after the last step (see "What a replay does not prove").
- The "trace" is the run file (all events with timestamps), not a Playwright trace zip.
- No `Stop` hook yet that offers verify after Claude Code edits UI files.
- `--timeout` is checked between flows; a suite flow already running keeps its own per-flow cap.
- For a local target each replay clears the app's cookies and storage for its origin; cookies are per host, so other
  apps on the same host (another port of `localhost`) are logged out in Autopilot's browser too. Give apps their own
  `*.localhost` host, or pass `--keep-state`.
