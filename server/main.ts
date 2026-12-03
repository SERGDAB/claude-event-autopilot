// Autopilot daemon body (started through server/index.ts, which runs server/boot.ts first).
// HTTP + WebSocket API per contracts/api.md, bound to 127.0.0.1.
import { setCrashHandler, setExitReason, setLockLostHandler } from './boot.js'; // P2 C1: already evaluated by index.ts
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import express from 'express';
import multer from 'multer';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import type { ClientMsg, RecordedEvent } from '../contracts/events.js';
import { REPO_ROOT, ensureHome, paths, readSettings } from './config.js'; // P2 M2: + readSettings
import { createRedactor } from './redact.js';
import { createBus } from './bus.js';
import { createGate } from './gate.js';
import { createOperator } from './operator.js';
import { createOperatorPool } from './operator-pool.js'; // P2 F2
import { effectiveSlots } from './concurrency.js'; // P2 F2
import { isolateMode, sessionCap } from './sessions.js'; // P2 F2
import { readRealChrome, realChromeActive } from './real-chrome.js'; // P2 F2
import { createFrameStream } from './frames.js'; // P2 F2
import { provideOperatorDeps } from './browser-host.js'; // P2 F2
import { createTaskManager, type TaskManager } from './tasks.js';
import { listActions, listPlaybooks, listRecipes } from './files.js';
import { requestErrorHandler, setupAskPayload, setupHandler } from './setup.js'; // [checkout]
import { firstPinOverHttpAllowed, hasPin, pinMessage, verifyPin } from './approval-pin.js'; // P2: approval PIN; P2 G1: first-PIN rule
import { approvePurchasePin, setPinAndWallet } from './wallet.js'; // P2 K1: the PIN opens the saved cards
import { mountRoutes, setRuntime, withTaskRunners } from './runtime.js'; // P2 (B1): task runners (hands mode), builder routes
import { taskSavings } from './savings.js'; // P2 (D1): "saved by replay"
import { addLogSecret, droppedLines, logger, setLogRedactor } from './log.js'; // P2 C1
import { createTaskStore } from './task-store.js'; // P2 C1
import { scheduleCleanup } from './retention.js'; // P2 C1
import { lockHosted, setDaemonPort, storedTestOrders, unlockHosted, validateTestOrders } from './test-orders.js'; // P2 H1; P2 H4: run unlocks

// P2 C1: structured log (server/log.ts); the old variadic call sites keep working.
const slog = logger('server');
const log = (msg: string, ...a: unknown[]) => slog.info(msg, a.length ? { detail: a.length === 1 ? a[0] : a } : undefined);

ensureHome();
const redactor = createRedactor();
setLogRedactor(redactor); // P2 C1: vault values learned at runtime are masked in the log too
const bus = createBus(redactor);
// P2: Strict/careful mode persists in AUTOPILOT_HOME/settings.json so it survives restarts (default on).
const SETTINGS = path.join(paths.home, 'settings.json');
const state = { careful: (() => { try { return JSON.parse(fs.readFileSync(SETTINGS, 'utf8')).careful !== false; } catch { return true; } })() };
let tasks: TaskManager | null = null;
// P2 F2: slots in force (1 unless tasks.parallel > 1 with isolated sessions on; server/concurrency.ts)
const slotsNow = () => effectiveSlots({ isolate: isolateMode() === 'per-session', sessionsMax: sessionCap(), realChrome: realChromeActive() || readRealChrome().enabled === true }); // real Chrome (attached or to be attached on launch): one slot
// P2 F2: one operator per running task, each with its own gate (ctl = its task; was tasks.current()) and no fallback
// to "the running task": a late call from a retiring session has no task and is denied.
// P2 F2: the shared profile's screencast: frames name the task that drives the profile (operator or runner task, never
// an isolated one); withheld while any instance is in wallet hidden mode.
const profileTask = () => tasks?.running().find((c) => !(c.task as { isolated?: boolean }).isolated)?.task.id;
const profileBus = { ...bus, emit: (e: Parameters<typeof bus.emit>[0]) => { const id = profileTask(); bus.emit(id && !e.task ? { ...e, task: id } : e); } };
const sharedFrames = createFrameStream(profileBus);
const pool = createOperatorPool({
  max: () => Math.max(1, slotsNow()),
  make: () => createOperator({
    bus, redactor, getCtl: () => null, provideFrames: false, sharedFrames,
    makeGate: (getCtl, b) => createGate(() => ({ home: paths.home, ctl: getCtl(), careful: state.careful, bus: b })),
  }),
});
provideOperatorDeps({ bus: profileBus, redactor, frames: sharedFrames, suppress: () => pool.suppressFrame() });
const operator = withTaskRunners(pool); // P2 (B1): hands tasks run in server/hands.ts
const tm = createTaskManager({ bus, operator, setupAsk: setupAskPayload, store: createTaskStore(paths.tasks, { redactor }), slots: slotsNow }); // P2 C1: + durable task table; P2 F2: slots
tasks = tm;
setRuntime({ bus, redactor, tm }); // P2 (B1)
(await import('./walls.js')).setWallDeps({ resolveAsk: (id, text) => tm.resolveAsk(id, text) }); // P2 B3: wall hand-offs resolve themselves
await import('./plugins.js'); // P2: builder modules register their hooks (server/hooks.ts) once, after the wiring above

// P2: keep the token across restarts so open cockpit tabs and saved links reconnect. server.json is removed on
// shutdown, so the token lives in its own 0600 file.
const token = (() => {
  const f = path.join(paths.home, '.cockpit-token');
  try { const t = fs.readFileSync(f, 'utf8').trim(); if (/^[0-9a-f]{64}$/.test(t)) return t; } catch { /* first start */ }
  const t = randomBytes(32).toString('hex');
  try { fs.writeFileSync(f, t, { mode: 0o600 }); } catch { /* read-only home: token just won't persist */ }
  return t;
})();
addLogSecret(token); // P2 C1: the cockpit token never reaches the log
const tokenHash = createHash('sha256').update(token).digest();
const tokenOk = (t: string | undefined | null) =>
  typeof t === 'string' && timingSafeEqual(createHash('sha256').update(t).digest(), tokenHash);

// ---------- HTTP ----------
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (_req, res) => { res.json({ ok: true, pid: process.pid }); });
app.get('/api/settings', (_req, res) => { res.json({ careful: state.careful, hasPin: hasPin() }); });
// P2: set or change the approval PIN. Changing needs the current PIN; setting the first one raises a visible toast so
// the user notices if anything but them did it.
app.post('/api/pin', async (req, res) => {
  // P2: token required (this route sits before the /api auth middleware).
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
  if (!m || !tokenOk(m[1].trim())) { res.status(401).json({ error: 'unauthorized' }); return; }
  const b = z.object({ pin: z.string(), current: z.string().optional() }).safeParse(req.body);
  if (!b.success) { res.status(400).json({ ok: false, error: 'pin required' }); return; }
  const first = !hasPin();
  // P2 G1 (S2): anything holding the daemon token (a coding agent can read server.json) could set the FIRST PIN and then
  // approve purchases with it. Over HTTP the first PIN is only set from the purchase card the user is looking at (the
  // cockpit's first-purchase form, while a purchase approval is pending); otherwise `autopilot pin set` in the user's
  // own terminal writes it directly (cli/autopilot.ts). Residual risk: a script with the token during a pending
  // purchase; the toast below and the plugin hook (which blocks /api/pin from Claude's shell) are the other layers.
  if (first && !firstPinOverHttpAllowed(tm)) {
    res.status(403).json({ ok: false, error: 'No approval PIN is set yet. The user sets it in their own terminal with `autopilot pin set`, or in the Autopilot cockpit on their first purchase card.' });
    return;
  }
  const r = await setPinAndWallet(b.data.pin, b.data.current).catch((e: Error) => ({ ok: false, error: `The PIN could not be saved (${e.message.slice(0, 120)}).` })); // P2 K1: binds the saved cards to the PIN
  if (r.ok && first) tm.noteFirstPinSet?.(); // P2 M6 (WAVE-M S3 review): a no-ask report that comes after this still denies
  if (r.ok) bus.emit({ t: 'toast', level: 'warn', text: first ? 'An approval PIN was set. If that was not you, stop Autopilot now.' : 'The approval PIN was changed.' });
  res.status(r.ok ? 200 : 400).json(r);
});

app.use('/api', (req, res, next) => {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
  if (!m || !tokenOk(m[1].trim())) { res.status(401).json({ error: 'unauthorized' }); return; }
  next();
});

const TaskBody = z.object({
  goal: z.string().min(1),
  site: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  projectDir: z.string().optional(),
  source: z.enum(['claude_code', 'user', 'mcp', 'eval']), // P2: + mcp (plugin MCP server), eval (harness)
  dryRun: z.boolean().optional(), // [checkout] autopilot do --dry-run
  kind: z.enum(['delegated', 'scenario']).optional(), // P2: autopilot test
  // P2 (Phase 0) TaskSpec extras
  intent: z.string().max(80).optional(),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  timeoutMs: z.number().int().min(10_000).max(6 * 3600_000).optional(),
  allowSites: z.array(z.string().regex(/^[a-z0-9.-]+$/i).max(253)).max(5).optional(), // P2
  flowId: z.string().max(200).optional(),
  heal: z.boolean().optional(), // P2 E3: false = strict replay
  group: z.string().regex(/^[A-Za-z0-9_.:-]{1,60}$/).optional(), // P2 F2: suite run / find fan-out (shared site locks)
  testOrders: z.object({ origins: z.array(z.string().max(300)).min(1).max(3), unlock: z.string().max(100).optional() }).strict().optional(), // P2 H1: granted origins only (validated below); P2 H4: + this run's PIN unlock (hosted origins)
  diet: z.enum(['lean']).optional(), screenshots: z.boolean().optional(), // P2 H3: lean test run
});
const ProvisionBody = z.object({
  service: z.string().min(1),
  needs: z.array(z.string().min(1)).min(1),
  projectDir: z.string().min(1),
  mode: z.string().min(1).default('test'),
});
const ScenarioBody = z.object({ text: z.string().min(1), dryRun: z.boolean().default(true) });
const AnswerBody = z.object({ text: z.string(), pin: z.string().optional() }); // P2: pin replaces 'interactive'

const absDir = (d?: string) => (d ? path.resolve(d) : undefined);

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown, res: express.Response): z.infer<T> | null {
  const r = schema.safeParse(body ?? {});
  if (!r.success) { res.status(400).json({ error: 'invalid body', issues: r.error.issues }); return null; }
  return r.data;
}

let stopping = false; // P2 C1: set by shutdown(); declared before any route reads it
// P2 C1: while shutting down, no new work (it would be persisted as queued and run on the next start).
app.use('/api', (req, res, next) => {
  if (stopping && req.method === 'POST' && /^\/(tasks|provision|scenarios)(\/?$)/.test(req.path)) { res.status(503).json({ error: 'Autopilot is shutting down; try again in a moment' }); return; }
  next();
});
app.post('/api/tasks', (req, res) => {
  const b = parse(TaskBody, req.body, res); if (!b) return;
  const toWhy = validateTestOrders(b); // P2 H1: test orders only on origins the user granted with the PIN
  if (toWhy) { res.status(400).json({ error: toWhy }); return; }
  const t = tm.create({
    goal: b.goal, source: b.source, kind: b.kind ?? 'delegated',
    ...(b.site ? { site: b.site } : {}), ...(b.params ? { params: b.params } : {}),
    ...(b.projectDir ? { projectDir: absDir(b.projectDir) } : {}),
    ...(b.kind === 'scenario' ? { dryRun: b.dryRun !== false } : b.dryRun ? { dryRun: true } : {}), // [checkout] tests: dry by default
    ...(b.intent ? { intent: b.intent } : {}), ...(b.outputSchema ? { outputSchema: b.outputSchema } : {}), // P2
    ...(b.timeoutMs ? { timeoutMs: b.timeoutMs } : {}), ...(b.allowSites ? { allowSites: b.allowSites.map((s) => s.toLowerCase()) } : {}), ...(b.flowId ? { flowId: b.flowId } : {}), // P2
    ...(b.heal !== undefined ? { heal: b.heal } : {}), // P2 E3
    ...(b.group ? { group: b.group } : {}), // P2 F2
    ...(b.testOrders ? { testOrders: storedTestOrders(b.testOrders), dryRun: false } : {}), // P2 H1; P2 H4: the ticket is never stored (its id is)
    ...(b.diet && b.kind === 'scenario' ? { diet: b.diet, ...(b.screenshots ? { screenshots: true } : {}) } : {}), // P2 H3: test runs only
  });
  res.json({ id: t.id });
});

// P2 H4 (B1): a hosted test origin needs the approval PIN at the start of each run. The user types it in their own
// terminal (autopilot suite run / verify --orders); the daemon checks it and keeps the unlock in memory for that run.
// Wrong PINs count toward the same lock as purchase approvals. The plugin hook keeps Claude's shell off these routes.
app.post('/api/orders/unlock', (req, res) => {
  const b = parse(z.object({ origin: z.string().max(300), pin: z.string().max(200) }).strict(), req.body, res); if (!b) return;
  const r = unlockHosted(b.pin, b.origin);
  if (r.ok) bus.emit({ t: 'toast', level: 'info', text: `Test orders unlocked for one run on ${b.origin.slice(0, 120)}.` });
  res.status(r.ok ? 200 : 403).json(r);
});
app.post('/api/orders/lock', (req, res) => {
  const b = parse(z.object({ ticket: z.string().max(100) }).strict(), req.body, res); if (!b) return;
  res.json({ ok: lockHosted(b.ticket) });
});
// P2 H4 end

// D1: computed once per finished task (it reads runs/outcomes.jsonl); the outcome row may land a moment after "done"
const savingsCache = new Map<string, ReturnType<typeof taskSavings>>();
function savingsOf(id: string) {
  if (savingsCache.has(id)) return savingsCache.get(id)!;
  let s: ReturnType<typeof taskSavings> = null;
  try { s = taskSavings(id); } catch { /* optional */ }
  if (s) { savingsCache.set(id, s); while (savingsCache.size > 200) savingsCache.delete(savingsCache.keys().next().value!); }
  return s;
}

app.get('/api/tasks/:id', async (req, res) => {
  const w = Number(req.query.wait ?? 0);
  const v = await tm.wait(req.params.id, Number.isFinite(w) && w > 0 ? Math.min(w, 120) : 0);
  if (!v) { res.status(404).json({ error: 'no such task (it may be older than the task history Autopilot keeps, or from another AUTOPILOT_HOME)' }); return; } // P2 C1
  // D1: a finished task that replayed a learned flow carries one "saved by replay" line
  const saved = v.state === 'done' ? savingsOf(v.id) : null;
  res.json(saved ? { ...v, savedByReplay: saved.line } : v);
});

app.post('/api/tasks/:id/answer', async (req, res) => {
  const b = parse(AnswerBody, req.body, res); if (!b) return;
  if (!tm.get(req.params.id)) { res.status(404).json({ error: 'no such task' }); return; }
  let pinOk = false;
  if (b.pin !== undefined && tm.pendingPurchase(req.params.id) && !/^\s*(no|deny|denied|reject|cancel)\b/i.test(b.text)) {
    // P2 K1: a purchase PIN must also open the saved cards (a replaced PIN file opens nothing); only purchases unlock
    const qid = tm.get(req.params.id)?.question?.id;
    const c = await approvePurchasePin(req.params.id, b.pin);
    if (!c.ok) { if (c.tamper) bus.emit({ t: 'toast', level: 'error', text: c.error }); res.status(403).json({ ok: false, error: c.error }); return; }
    if (c.warning) bus.emit({ t: 'toast', level: 'warn', text: c.warning });
    // the PIN was checked for the question pending before the await: answer only that one
    if (tm.get(req.params.id)?.question?.id !== qid) { res.status(409).json({ ok: false, error: 'That approval is no longer pending; nothing was approved.' }); return; }
    pinOk = true;
  } else if (b.pin !== undefined && tm.pendingUserOnly?.(req.params.id)) { // P2 G1 (S3): + risky steps
    const c = verifyPin(b.pin);
    if (!c.ok) { res.status(403).json({ ok: false, error: pinMessage(c) }); return; }
    pinOk = true;
  }
  const ok = tm.answer(req.params.id, b.text, pinOk);
  if (ok === 'cockpit_only' && tm.get(req.params.id)?.question?.kind === 'setup') {
    res.status(403).json({ ok: false, error: 'The setup form (name, mobile, card, limits) can only be filled by the user in the Autopilot cockpit. Ask the user to open it; do not answer it yourself.' });
    return;
  }
  if (ok === 'pin_required' || ok === 'cockpit_only') {
    res.status(403).json({ ok: false, error: 'Only the user can approve a purchase, with their approval PIN: in the Autopilot cockpit, or by typing `autopilot answer <task_id> approve` in their own terminal (it asks for the PIN). Ask the user; never ask them for the PIN in chat and do not approve it yourself.' });
    return;
  }
  if (ok === 'user_required') { // P2 G1 (S3)
    res.status(403).json({ ok: false, error: 'Only the user can approve this step (a delete, a script, or another risky action): in the Autopilot cockpit, in the Autopilot prompt of their Claude client, or with `autopilot answer <task_id> approve` in their own terminal (it asks for the approval PIN). You may pass on a "deny". Do not approve it yourself.' });
    return;
  }
  res.json(ok ? { ok } : { ok, error: 'task has no pending question' });
});

// B4: the user's thumbs up/down on a finished task (appended to runs/outcomes.jsonl; server/outcomes.ts)
app.post('/api/tasks/:id/verdict', async (req, res) => {
  const b = parse(z.object({ verdict: z.enum(['up', 'down']) }), req.body, res); if (!b) return;
  if (!tm.get(req.params.id)) { res.status(404).json({ error: 'no such task' }); return; }
  res.json({ ok: true, ...(await import('./outcomes.js')).recordVerdict(req.params.id, b.verdict) });
});

app.post('/api/tasks/:id/cancel', async (req, res) => {
  if (!tm.get(req.params.id)) { res.status(404).json({ error: 'no such task' }); return; }
  res.json({ ok: await tm.cancel(req.params.id) });
});

app.post('/api/provision', (req, res) => {
  const b = parse(ProvisionBody, req.body, res); if (!b) return;
  const t = tm.create({
    goal: `Provision ${b.service} (${b.mode} mode): ${b.needs.join(', ')}`,
    source: 'claude_code', kind: 'delegated', site: b.service, projectDir: absDir(b.projectDir),
    provision: { service: b.service, needs: b.needs, mode: b.mode },
  });
  res.json({ id: t.id });
});

app.post('/api/scenarios', (req, res) => {
  const b = parse(ScenarioBody, req.body, res); if (!b) return;
  const t = tm.create({ goal: b.text, source: 'user', kind: 'scenario', dryRun: b.dryRun });
  res.json({ id: t.id });
});

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => { fs.mkdirSync(paths.uploads, { recursive: true }); cb(null, paths.uploads); },
    filename: (_req, file, cb) => {
      const base = path.basename(file.originalname || 'file').replace(/[^\w.-]+/g, '_').replace(/^\.+/, '').slice(0, 100) || 'file';
      cb(null, `${Date.now()}-${randomBytes(3).toString('hex')}-${base}`);
    },
  }),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
});
app.post('/api/uploads', (req, res) => {
  upload.single('file')(req, res, (err: unknown) => {
    if (err) { res.status(400).json({ error: (err as Error).message ?? String(err) }); return; }
    if (!req.file) { res.status(400).json({ error: 'missing file field' }); return; }
    res.json({ path: req.file.path });
  });
});

// [checkout] One-time setup form: cockpit only (bearer token AND an allowed Origin; no Origin -> 403). See server/setup.ts.
app.post('/api/wallet/setup', setupHandler({
  tokenOk, allowedOrigins: () => allowedOrigins(), redactor,
  isPendingSetup: (id) => tm.isPendingSetup(id), resolveAsk: (id, text) => tm.resolveAsk(id, text),
}));

// P2 F2: slots in force, running tasks (lane, isolated) and site locks
app.get('/api/tasks-parallel', (_req, res) => { res.json(tm.parallelStats()); });
app.get('/api/actions', (req, res) => { res.json(listActions(String(req.query.site ?? ''))); });
app.get('/api/playbooks', (_req, res) => { res.json(listPlaybooks()); });
app.get('/api/recipes', (_req, res) => { res.json(listRecipes()); });
mountRoutes(app); // P2 (B1): builder routes (behind the bearer check above)
// P2 C1: graceful stop over HTTP (Windows has no SIGTERM for a windowless daemon): `autopilot stop`.
app.post('/api/shutdown', (_req, res) => { res.json({ ok: true, pid: process.pid }); setTimeout(() => void shutdown('autopilot stop'), 50); });
app.use('/api', (_req, res) => { res.status(404).json({ error: 'not found' }); });

// P2 N1: no postinstall restores web/dist any more (npm's git fetcher would npm-install every dev package to run it):
// a clone without a build serves the committed web-dist/ (the plugin launcher still copies it to web/dist)
const webDist = fs.existsSync(path.join(REPO_ROOT, 'web', 'dist', 'index.html')) ? path.join(REPO_ROOT, 'web', 'dist') : path.join(REPO_ROOT, 'web-dist');
if (fs.existsSync(webDist)) {
  app.use(express.static(webDist));
  app.get('/', (_req, res) => res.sendFile(path.join(webDist, 'index.html')));
}

// [checkout] logs method/path/type only: request bodies (card data on /api/wallet/setup) never reach the log
app.use(requestErrorHandler((...a: unknown[]) => slog.warn(String(a[0]), { detail: a.slice(1) }))); // P2 C1

// ---------- WebSocket ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
const clients = new Set<WebSocket>();
let port = 0;
let url = '';

const allowedOrigins = () => new Set([
  `http://127.0.0.1:${port}`, `http://localhost:${port}`, 'http://localhost:5173', 'http://127.0.0.1:5173',
]);

server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url ?? '/', 'http://127.0.0.1');
  const origin = req.headers.origin;
  const ok = u.pathname === '/ws' && tokenOk(u.searchParams.get('token')) && !!origin && allowedOrigins().has(origin); // P2: cockpit pages only (a script without Origin could approve purchases over ws)
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (!ok) { log('ws rejected', { path: u.pathname, origin }); ws.close(1008, 'forbidden'); return; }
    wss.emit('connection', ws, req);
  });
});

const ClientMsgSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('send'), text: z.string().min(1), files: z.array(z.string()).optional(), taskId: z.string().max(40).optional() }), // P2 F2
  z.object({ t: z.literal('stop'), taskId: z.string().max(40).optional() }), // P2 F2
  z.object({ t: z.literal('scenario'), text: z.string().min(1), dryRun: z.boolean().optional() }),
  z.object({ t: z.literal('approve'), id: z.string(), decision: z.enum(['approved', 'edited', 'denied']), finalText: z.string().optional(), pin: z.string().optional() }),
  z.object({ t: z.literal('answer'), id: z.string(), text: z.string() }),
  z.object({ t: z.literal('careful'), on: z.boolean() }),
]);

let msgSeq = 0;
async function onClientMsg(m: ClientMsg) {
  switch (m.t) {
    case 'send': {
      // P2 F2: to the task on screen (or the only running one); several running and none named: a new task
      // A named task that already ended (the cockpit still shows it) falls back to the only running task, as before.
      const runningNow = tm.running();
      const target = (m.taskId ? tm.control(m.taskId) : null) ?? (runningNow.length === 1 ? runningNow[0] : null);
      if (target) { operator.sendUserText(m.text, m.files, target.task.id); break; }
      bus.emit({ t: 'user_msg', msgId: `u${Date.now()}_${++msgSeq}`, text: m.text, ...(m.files ? { files: m.files } : {}) });
      tm.create({ goal: m.text, source: 'user', kind: 'delegated', ...(m.files?.length ? { params: { files: m.files } } : {}) });
      break;
    }
    case 'stop': { // P2 F2: the named task (running or queued); without a name every running task (emergency stop)
      // a named task that is no longer running or queued: stop what runs (never a silent no-op)
      if (m.taskId && (await tm.cancel(m.taskId))) break;
      await Promise.all(tm.running().map((c) => tm.cancel(c.task.id)));
      break;
    }
    case 'scenario': tm.create({ goal: m.text, source: 'user', kind: 'scenario', dryRun: m.dryRun ?? true }); break;
    case 'approve':
      // P2: purchases need the PIN on every path (a script can fake the cockpit's Origin header).
      if (m.decision !== 'denied' && tm.isPurchaseApproval(m.id)) {
        // P2 K1: the PIN must also open the saved cards; they open for this approval's task only
        const owner = tm.approvalTask?.(m.id);
        if (!owner) { bus.emit({ t: 'toast', level: 'error', text: 'That purchase approval is no longer pending.' }); break; }
        const c = await approvePurchasePin(owner, m.pin);
        if (!c.ok) { bus.emit({ t: 'toast', level: 'error', text: c.error }); break; }
        if (c.warning) bus.emit({ t: 'toast', level: 'warn', text: c.warning });
      }
      tm.resolveApproval(m.id, m.decision, m.finalText); break;
    case 'answer': tm.resolveAsk(m.id, m.text); break;
    case 'careful':
      state.careful = m.on;
      try {
        let cur: Record<string, unknown> = {};
        try { cur = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); } catch { /* new file */ }
        fs.writeFileSync(SETTINGS, JSON.stringify({ ...cur, careful: m.on }, null, 2)); // merge: keeps `browser`
      } catch { /* keep in memory */ }
      operator.setCareful(m.on);
      bus.emit({ t: 'toast', level: 'info', text: `Careful mode ${m.on ? 'on' : 'off'}` });
      break;
  }
}

wss.on('connection', (ws: WebSocket) => {
  clients.add(ws);
  log('cockpit connected', clients.size);
  for (const e of bus.backlog()) ws.send(JSON.stringify(e));
  const unsub = bus.subscribe((e: RecordedEvent) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(e)); });
  ws.on('message', (raw) => {
    let parsed: unknown;
    try { parsed = JSON.parse(raw.toString()); } catch { return; }
    const r = ClientMsgSchema.safeParse(parsed);
    if (!r.success) { ws.send(JSON.stringify({ t: 'toast', level: 'warn', text: 'Invalid message', ts: Date.now() })); return; }
    onClientMsg(r.data as ClientMsg).catch((err) => log('client msg failed', err));
  });
  ws.on('close', () => { clients.delete(ws); unsub(); log('cockpit disconnected', clients.size); });
});

// Open the cockpit once per task when it needs the user and no cockpit is connected.
const openedFor = new Set<string>();
function openUrl(u: string) {
  if (process.env.AUTOPILOT_NO_OPEN === '1' || readSettings().openCockpit === false) return; // P2 M2: + a setting (Codex passes no custom env vars to MCP servers)
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  execFile(cmd, [u], (err) => { if (err && process.platform !== 'win32') slog.warn('could not open the cockpit', { code: (err as NodeJS.ErrnoException).code }); }); // P2 C1: explorer.exe exits 1 on success; never log the URL (token)
}
bus.subscribe((e) => {
  if (e.t !== 'approval' && e.t !== 'ask') return;
  const taskId = e.t === 'ask' ? e.taskId : e.task ?? tm.current()?.task.id ?? e.id; // P2 F2: the approval's own task
  if (clients.size > 0 || openedFor.has(taskId)) return;
  openedFor.add(taskId);
  log('opening cockpit for', taskId);
  openUrl(`${url}/?token=${token}`);
});
bus.subscribe((e) => {
  // P2 C1: ids, states and kinds only: goals, questions and approval details (names, addresses) stay in the run files.
  if (e.t === 'task_new') slog.info('task created', { task: e.id, source: e.source, kind: e.kind });
  else if (e.t === 'task_state') slog.info('task state', { task: e.id, state: e.state, ...(e.note ? { note: e.note.slice(0, 200) } : {}) });
  else if (e.t === 'toast') slog[e.level === 'error' ? 'error' : e.level === 'warn' ? 'warn' : 'info']('toast', { text: e.text.slice(0, 200) });
  else if (e.t === 'approval') slog.info('approval requested', { id: e.id, risk: e.risk, purchase: !!e.purchase });
  else if (e.t === 'ask') slog.info('question for the user', { id: e.id, task: e.taskId, kind: e.kind ?? 'question' });
});

// ---------- Start / stop ----------
function listen(p: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onErr = (err: NodeJS.ErrnoException) => { server.off('listening', onOk); reject(err); };
    const onOk = () => { server.off('error', onErr); resolve((server.address() as { port: number }).port); };
    server.once('error', onErr);
    server.once('listening', onOk);
    server.listen(p, '127.0.0.1');
  });
}

const wanted = Number(process.env.AUTOPILOT_PORT ?? 7777);
try {
  port = await listen(Number.isFinite(wanted) ? wanted : 7777);
} catch (err) {
  if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
  log(`port ${wanted} busy, using a free port`);
  port = await listen(0);
}
url = `http://127.0.0.1:${port}`;
setDaemonPort(port); // P2 H1: never a test-orders origin
fs.writeFileSync(paths.serverJson, JSON.stringify({ url, token, pid: process.pid }, null, 2), { mode: 0o600 });
fs.chmodSync(paths.serverJson, 0o600);
log(`listening on ${url} (home ${paths.home}, pid ${process.pid})`);
// P2 C1: an explicit start clears the `autopilot stop` marker (it only blocks automatic restarts by MCP servers).
// Read it first: after a deliberate stop nothing queued resumes.
const stoppedOnPurpose = fs.existsSync(path.join(paths.home, 'stopped.json'));
try { fs.rmSync(path.join(paths.home, 'stopped.json'), { force: true }); } catch { /* none */ }
// P2 C1: crash recovery: tasks that were running become interrupted, young queued dry runs resume.
const restored = tm.restore({ stoppedOnPurpose });
setLockLostHandler(() => void shutdown('lock lost'));
if (restored.interrupted || restored.resumed || restored.kept) slog.info('task table restored', restored);
setCrashHandler((reason) => void tm.abortCurrent(reason));
// P2 C1: retention sweep a few minutes after start, then daily.
const stopCleanup = scheduleCleanup((r) => {
  if (r instanceof Error) slog.warn('cleanup failed', { err: r });
  else if (r.deleted.length || r.skipped.length) slog.info('cleanup', { deleted: r.deleted.length, bytes: r.bytes, skipped: r.skipped.length });
});

function removeServerJson() {
  try {
    const cur = JSON.parse(fs.readFileSync(paths.serverJson, 'utf8'));
    if (cur.pid === process.pid) fs.unlinkSync(paths.serverJson);
  } catch { /* already gone */ }
}
// P2 C1: stop accepting work, cancel the running and queued tasks (persisted with a note), close the operator (its
// SDK session and the browser host: Chrome and the Playwright MCP sessions), cockpit sockets and HTTP, then exit.
async function shutdown(sig: string) {
  if (stopping) return;
  stopping = true;
  setExitReason(`shutdown (${sig})`);
  slog.info('shutting down', { reason: sig });
  removeServerJson();
  stopCleanup();
  for (const ws of clients) ws.close(1001, 'server stopping');
  const hard = setTimeout(() => { setExitReason(`shutdown (${sig}) timed out after 10 s`); process.exit(0); }, 10_000);
  hard.unref();
  try { await tm.stopAll(sig === 'autopilot stop' ? 'Autopilot was stopped (`autopilot stop`)' : `Autopilot was stopped (${sig})`); } catch (err) { slog.warn('cancel on shutdown failed', { err }); }
  try { await operator.close(); } catch (err) { slog.warn('operator close failed', { err }); }
  server.closeAllConnections?.();
  server.close();
  if (droppedLines()) process.stderr.write(`[autopilot] ${droppedLines()} log lines could not be written (disk full?)\n`);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGHUP', () => void shutdown('SIGHUP')); // P2 C1: Windows console window closed / terminal hangup
if (process.platform === 'win32') process.on('SIGBREAK', () => void shutdown('SIGBREAK')); // P2 C1: Ctrl+Break
process.on('exit', removeServerJson);
