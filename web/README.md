# Cockpit (P2)

React + Vite + Tailwind. The whole UI is `events.reduce(reduce)` over `UIEvent`s from `contracts/events.ts`
(`src/state.ts`). `src/cockpit.tsx` feeds it from a recording or the live WebSocket.

```
cd web
npm install
npm run dev            # http://localhost:5173
npm run build          # -> web/dist (the server serves this at /)
```

## Replay (stage backup, no backend)

**Stage demo:** `http://localhost:5173/?replay=/story.jsonl`. You type `/autopilot` in Claude Code, Autopilot
shops on the demo store, you type the password, approve the order, and Claude Code gets order #NM-10427 back.
Built from real screenshots of `demo/shop` by `node demo/story/make-story.mjs`.


`http://localhost:5173/?replay=/demo.jsonl` plays `public/demo.jsonl` (a copy of `contracts/fixtures/demo.jsonl`).
Add `&speed=2` or `4`. Any `runs/<ts>.jsonl` works too: copy it into `web/public/` (or `runs/golden/`) and point
`?replay=` at it. Approve / Done / Send echo locally in replay so the buttons work on stage.

The replay is an **interactive demo**: it opens on a title card (`&intro=0` skips it) and holds at every approval and
hand-off until you answer (`&auto=1` plays straight through). Drag the timeline to scrub; markers show tasks,
approvals and results. Keys: `Space` play/pause, `←/→` step, `1/2/3` speed, `↵` approve or continue, `D` deny,
`E` edit, `C` transcript, `I` run details, `O` results, `/` message the agent, `?` all shortcuts.

## Live (for P1)

- The cockpit connects to `/ws?token=<token>` on its own origin, with `token` taken from the page URL (`?token=`),
  and calls the HTTP API with `Authorization: Bearer <token>`.
- Dev: Vite proxies `/api` and `/ws` to `AUTOPILOT_URL`, default **`http://127.0.0.1:7777`** (the server's port). Open
  `http://localhost:5173/?token=<token from $AUTOPILOT_HOME/server.json>`. Another port: start Vite with `AUTOPILOT_URL=http://127.0.0.1:<port> npm run dev`.
- Allowed WebSocket `Origin`s needed: the server's own origin and `http://localhost:5173` (as in `api.md`).
- On (re)connect the cockpit clears its state and expects the server to replay the current task's events first.
- Events without `ts` get `Date.now()` on arrival; sending `ts` is fine too.
- Sent up: every `ClientMsg` (`send`, `stop`, `scenario` with `dryRun`, `approve`, `answer`, `careful`).
  Uploads go to `POST /api/uploads` (multipart field `file`) before `send`.
- Read: `GET /api/playbooks` (playbook popover).

## Layout

| File | What |
|---|---|
| `src/state.ts` | State shape and reducer |
| `src/App.tsx`, `src/stage/*` | Stage layout: viewport, human-in-the-loop overlay, timeline, metrics, drawers, title card |
| `src/cockpit.tsx` | Replay / live event source, `useCockpit()`, `useNow()` |
| `src/components/Chat.tsx`, `Composer.tsx` | Chat, tool chips, scenario box with dry-run, uploads, suggestion chips |
| `src/components/Header`, `Ladder`, `PlanStepper`, `LiveView`, `TaskQueue`, `RunStats`, `PlaybookShelf` | Mission board |
| `src/components/ApprovalTray`, `NeedsYou`, `ResultCards`, `TestReport`, `Toasts`, `CommandPalette` | Actions and results |

Note for Windows: `vite.config.ts` sets an inline PostCSS config so a stray `postcss.config.js` in a parent folder
(e.g. the home folder) is ignored.
