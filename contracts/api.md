# Autopilot server API (contract, owned by P1)

Server binds **127.0.0.1 only**. Every HTTP request carries the token in the header
`Authorization: Bearer <token>`. The WebSocket takes it as `?token=` and also checks the `Origin` header.
The server writes `~/.autopilot/server.json` = `{ url, token, pid }`.

Event and message types: `contracts/events.ts`.

## HTTP

| Endpoint | Body / query | Response | Purpose |
|---|---|---|---|
| `POST /api/tasks` | `{goal, site?, params?, projectDir?, source}` | `{id}` | submit a task (`source`: `claude_code` \| `user`) |
| `GET /api/tasks/:id?wait=45` | | `{id, state, summary?, data?, question?}` | long-poll: returns after ≤ `wait` s or on a state change |
| `POST /api/tasks/:id/answer` | `{text}` | `{ok}` | answer a `needs_user` task |
| `POST /api/tasks/:id/cancel` | | `{ok}` | cancel |
| `POST /api/provision` | `{service, needs[], projectDir, mode}` | `{id}` | provisioning task |
| `POST /api/scenarios` | `{text, dryRun?=true}` | `{id}` | scenario test from the cockpit |
| `POST /api/uploads` | multipart, field `file` | `{path}` | chat attachment, saved in `AUTOPILOT_HOME/uploads/` |
| `GET /api/actions?site=` | | `[{name, params, description, readOnly}]` | learned named actions |
| `GET /api/playbooks` | | `[{domain, path, updatedAt}]` | playbook files |
| `GET /api/recipes` | | `[{service, path, updatedAt}]` | recipe files |
| `WS /ws?token=` | | | `UIEvent`s down, `ClientMsg` up |

`state` values are `TaskState` from `events.ts`. `question` is present when `state` is `needs_user`
(`{id, text, kind, options?}`); approvals waiting on the user also surface here as questions, so a caller
with no cockpit can relay them.

P2 E2 additions (optional fields; older callers ignore them):
- `GET /api/tasks/:id` may carry `waitingLimit: {resetAt, reason}` (state `queued`: the operator hit a usage limit;
  the task resumes by itself after `resetAt`; do not submit it again) and `limitHit: {resetAt}` (state `failed`: it
  stopped at a usage limit and was not resumable). CLI `do/test/find/wait` return at once with `waiting_limit` /
  `limit_hit`.
- `POST /api/tasks`: `timeoutMs` below 60 s is raised to 60 s. A `scenario` task with `source: user`, a `site` and no
  `allowSites` gets `allowSites: [site]` by default (deletes and scripts still ask; purchases need the PIN);
  `allowSites: []` opts out. `params.postal: {code}` (from `autopilot find --postal`) lets that postal code be typed
  into a postal field on the shops the goal names.

On WebSocket connect the server first replays the current task's events so a freshly opened cockpit
catches up, then streams live.

## Cockpit hosting and token

- The server serves `web/dist` at `/`.
- `autopilot board` opens `http://127.0.0.1:<port>/?token=<token>`. The cockpit reads `token` from the URL
  and connects to `/ws?token=<token>`.
- Allowed WebSocket origins: the server's own origin, plus `http://localhost:5173` in dev (Vite).
- Chat file attach: upload with `POST /api/uploads`, then send `{t:'send', text, files:[path]}`.

## `autopilot` command

Every command prints exactly one JSON object to stdout.

| Command | Returns |
|---|---|
| `autopilot do "<goal>" [--site s] [--project dir] [--wait 45]` | `{task_id, state, summary?, data?, question?}`, within ~`wait` s even if still running |
| `autopilot wait <task_id> [--wait 45]` | same shape, when `state` is `done`, `failed`, `needs_user` or the wait expires |
| `autopilot answer <task_id> "<text>"` | `{ok}` |
| `autopilot cancel <task_id>` | `{ok}` |
| `autopilot actions <site>` | `{site, actions:[{name, params, description, readOnly}]}` |
| `autopilot provision <service> --needs A,B [--project dir] [--mode test]` | same shape as `do`; `data` holds **only env var names and resource ids, never values** |
| `autopilot board` | `{url}` (opens the cockpit) |
| `autopilot server` | runs the server in the foreground |
| `autopilot install-skill [--merge] [--project dir]` | result of `installSkill()` below |
| `autopilot verify [--base main] [--url u] [--suite s] [--flow ids] [--report md\|json] [--out f] [--plan]` (P2 E1, docs/verify.md) | `{ok, exitCode, reason, target, counts:{pass,fail,cannot-tell}, flows:[{id, tier, verdict, why?}], modelCalls, costUsd, dir, report, markdown}`; exit 0 pass · 1 fail · 2 could not start · 3 timeout · 4 cannot tell |
| `autopilot flows diff <id>[@vN]` (P2 E3) | `{id, version, base, label, state, chain:[{version, label, how, state, from, lines, changes}], note, decide?}`: a repaired/relearned version vs the last approved one |
| `autopilot flows approve\|reject <id>@vN` (P2 E3) | `{ok, flow, status, review}`; refused without a real terminal (TTY) and, when set, without the approval PIN |
| `autopilot suite run <site> --no-heal` (P2 E3) | strict replay: approved flows only; a failed step fails the flow (no repair, no retry); also `AUTOPILOT_NO_HEAL=1` |
| `autopilot doctor --privacy [--project dir]` (P2 E3) | `{ok, home:{path, bytes, entries}, outsideHome, onlyWhenYouAsk, lastRun:{taskId, hosts, files}, project:{dir, artefacts, exportedByYou, git?}}`; exit 1 when artefacts are found |

Task body (P2 E3): `POST /api/tasks` accepts `heal: false` (strict replay; E1's `verify` passes it). `flow_run` takes
`heal: false` for one call.

Auto-start: if `~/.autopilot/server.json` has no live server, the command starts one detached. When an
approval is needed and no cockpit is connected, it opens the cockpit.

## `cli/install-skill.ts` (written by P2, called by P1's CLI)

```ts
export async function installSkill(opts: { merge?: boolean; projectDir?: string }):
  Promise<{ skillPath: string; settingsSnippet: object; merged: boolean }>;
```

## Change rule

Only P1 edits `events.ts` and `api.md`. P2 owns `contracts/fixtures/`.

## P2 C4 additions

| Endpoint | Body / query | Response | Purpose |
|---|---|---|---|
| `GET /api/browser/status` | | `{mode: 'own-window'\|'real-chrome', realChrome: {enabled, consent, consentAt, extension, lastFallback}}` | which browser Autopilot drives |
| `POST /api/browser/detach` | | `{ok, detached}` | disconnect from the user's Chrome now (Chrome and its tabs stay open) |
| `POST /api/hands/start` | `+ cli?: boolean` | | CLI sessions (`autopilot hands`) have no heartbeat; the 10 min idle limit ends them |
| `GET /api/hands/pending/:id` | | `+ wall?: true` | the pending hand-off is a bot check that resolves itself |

Hands tool `browser_snapshot` takes `{full?: boolean}` (default: interactive-only view). Internal tool `site_routes(domain, product?)`.
