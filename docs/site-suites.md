# Site suites: test all the flows of your own web app, every night, as a real person would

Autopilot signs up with its own inbox, logs in with a vault password, clicks through your site in a real browser and
checks the results in code. A suite is a JSON file of flows for one site; each flow is an unattended, dry-run scenario.

```sh
autopilot suite init example.com          # writes AUTOPILOT_HOME/suites/example.com.json (edit goals and checks)
autopilot suite run example.com --report  # runs every enabled flow in dependency order; report + diff vs the last run
autopilot suite run example.com --flow login,search
autopilot suite schedule example.com --daily 03:00   # Task Scheduler / launchd / cron; --print shows it first
autopilot suite unschedule example.com
autopilot suite list                      # last run per site (also in the cockpit: Run details → Site suites)
```

Example: `docs/examples/suites/kortkongen.localhost.json` (the local demo shop; run live).

## What a flow is
`goal` (steps in plain words), `needs` (flows that must pass first), `requires: ["account"]`, `allowSite` (permission to
change state on the site; false = read only), `checks` (in code: `url`, `urlNever`, `inbox`, `vault`; reported:
`step`, `data`), `expect: "blocked"` + `humanOnly` for known human-only steps (age/ID checks), `cleanup` for anything
the flow creates (titles must start with `TEST –`). Every flow also gets safety checks: no purchase, stayed on the site.

Results per flow: `pass`, `PASS (reported only)` (no code check backed it), `blocked` (known human-only step),
`fail`, `skipped`, `error` (daemon busy/down, operator crash). Reports: `AUTOPILOT_HOME/runs/suites/<site>/*.json|md`,
with "login broke since 2026-12-01 03:00" style lines.

Guard rails: one account per real site (signup only runs when the vault has none; `fresh-local` only on `*.localhost`),
no retries for flows that create accounts or data, failed cleanups block data-creating flows until
`autopilot suite leftovers <site> --clear`, approvals are always denied in unattended runs, purchases never happen
(dry run, no PIN), and a scheduled run refuses a suite file that changed since it was scheduled.

## Exit codes (for CI)
`0` ok · `1` a flow failed, errored or got worse than the last run, or a cleanup failed / leftovers remain ·
`2` config error or the suite file changed since scheduling · `3` degraded (all skipped, no code-backed pass, or, P2 E1,
any pass resting on the operator's report only: that is "cannot tell", never a pass; each flow row carries `verdict`) ·
`4` another run of the same suite is in progress.

## CI recipe
Two layers. The suite is the "real person" check (an AI operator in a real browser, needs your machine's signed-in
Autopilot, so it runs on a self-hosted runner). Learned flows exported as plain Playwright specs run anywhere, with no AI.

```yaml
# .github/workflows/site-flows.yml
name: site flows
on:
  schedule: [{ cron: "0 3 * * *" }]
  workflow_dispatch:
jobs:
  suite:                       # AI-driven, on the machine where Autopilot is set up (vault, inbox, operator login)
    runs-on: [self-hosted, autopilot]
    steps:
      - run: autopilot suite run example.com --report
        env: { AUTOPILOT_HOME: ${{ vars.AUTOPILOT_HOME }} }
      - if: always()
        uses: actions/upload-artifact@v4
        with: { name: suite-report, path: "${{ vars.AUTOPILOT_HOME }}/runs/suites/example.com/" }
  specs:                       # no AI: replay what the suite learned, as Playwright tests
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci && npx playwright install --with-deps chromium
      - run: npx playwright test tests/autopilot/
        env:   # names come from the export's "env" list, e.g. {{vault:example.com/password}} → VAULT_EXAMPLE_COM_PASSWORD
          VAULT_EXAMPLE_COM_USERNAME: ${{ secrets.TEST_USER }}
          VAULT_EXAMPLE_COM_PASSWORD: ${{ secrets.TEST_PASSWORD }}
```

Make the specs once (and again when a flow changes): `autopilot flows example.com` lists learned flows, then
`autopilot flow export --spec example.com/<flow> --out tests/autopilot` writes a spec whose vault placeholders become
environment variables (card and pay steps are left out). Commit the specs; the suite job keeps re-learning them.
