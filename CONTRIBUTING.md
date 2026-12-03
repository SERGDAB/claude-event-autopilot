# Contributing

Thanks for helping. Issues and pull requests are welcome.

## Set up

```bash
npm ci
(cd web && npm ci)
```

Node.js 20 or newer. See "Developers: install from a clone" in the [README](README.md) for running it locally.

## Before you open a pull request

```bash
npx tsc -p .            # server, CLI, contracts
(cd web && npx tsc -p .) # cockpit
npm test                # every server/*.test.ts, no model and no real sites
```

- Tests must not touch your real `~/.autopilot`: `npm test` sets `AUTOPILOT_TEST=1`; use a temporary
  `AUTOPILOT_HOME` for anything you run by hand.
- Use only fake data in tests and examples (`*.localhost`, `example.com`, test card numbers).
- After editing `skill/SKILL.md`, run `node scripts/sync-plugin-skill.mjs`. Install lines are generated: run
  `node scripts/install-links.mjs` rather than editing them by hand.
- Security problems: please follow [SECURITY.md](SECURITY.md) instead of opening an issue.

By contributing you agree that your work is released under the [MIT License](LICENSE).
