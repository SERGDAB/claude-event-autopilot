// P2 C1: structured logging. One JSON object per line: {ts, level, component, msg, pid, ...fields}, redacted, capped.
// Sink: AUTOPILOT_HOME/logs/server.log with size rotation (server.log.1 .. .N) once the daemon calls initLogFile().
// Before that (CLI, tests, the MCP stdio server) entries go to STDERR. Nothing here ever writes to stdout, and nothing
// here ever throws (a full disk drops the line).
import fs from 'node:fs';
import path from 'node:path';
import { format } from 'node:util';
import type { Redactor } from './types.js';
import { createRedactor } from './redact.js';

export type Level = 'debug' | 'info' | 'warn' | 'error';
const RANK: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_LINE = 8 * 1024;

type Sink = { file: string; maxBytes: number; files: number; size: number; mirror: boolean };
let sink: Sink | null = null;
let minLevel: Level = (['debug', 'info', 'warn', 'error'] as Level[]).includes(process.env.AUTOPILOT_LOG_LEVEL as Level)
  ? (process.env.AUTOPILOT_LOG_LEVEL as Level) : 'info';
const fallback = createRedactor();
let redactor: Redactor = fallback;
const extraSecrets = new Set<string>();
let dropped = 0;

/** Query parameters whose values never reach the log (cockpit token, magic links, signed URLs). */
const SECRET_QUERY = /([?&#](?:token|code|key|sig|signature|secret|password|pass|auth|access_token|id_token|otp)=)[^&#\s"']+/gi;

/** The daemon's redactor (it learns vault values at runtime). */
export function setLogRedactor(r: Redactor) { redactor = r; }
/** A value that must never be logged, whatever its length (the cockpit token). */
export function addLogSecret(v: string) { if (v && v.length >= 4) extraSecrets.add(v); }
export function setLogLevel(l: Level) { if (RANK[l]) minLevel = l; }

export function redactLine(s: string): string {
  // Cap BEFORE the redactor too: it skips strings over 200 KB. Cap twice so a secret cut at the first boundary is gone.
  let out = s.length > MAX_LINE * 2 ? s.slice(0, MAX_LINE * 2) : s;
  for (const v of extraSecrets) if (out.includes(v)) out = out.split(v).join('••••');
  out = out.replace(SECRET_QUERY, '$1••••');
  try { out = redactor.redact(out); } catch { /* keep the masked-by-hand text */ }
  return out.length > MAX_LINE ? out.slice(0, MAX_LINE) + '…(cut)' : out;
}

/** Route entries to a rotating file. maxBytes per file, `files` rotated copies kept. */
/** `mirror`: also print to stderr (foreground `autopilot server` in a terminal). */
export function initLogFile(file: string, o: { maxBytes?: number; files?: number; level?: Level; mirror?: boolean } = {}) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* reported by doctor */ }
  let size = 0;
  try { size = fs.statSync(file).size; } catch { /* new */ }
  sink = { file, maxBytes: Math.max(64 * 1024, o.maxBytes ?? 5 * 1024 * 1024), files: Math.max(1, Math.min(50, o.files ?? 5)), size, mirror: o.mirror ?? !!process.stderr.isTTY };
  if (o.level) setLogLevel(o.level);
}
export const logFile = () => sink?.file ?? null;

let rotateBackoffUntil = 0;
function rotate(s: Sink) {
  if (Date.now() < rotateBackoffUntil) return;
  // Move the live file aside FIRST: if that fails (Windows: a reader holds it without share-delete), shift nothing,
  // so the rotated history is never lost; try again in a minute.
  const aside = `${s.file}.rotating`;
  try { fs.renameSync(s.file, aside); } catch { rotateBackoffUntil = Date.now() + 60_000; return; }
  try {
    try { fs.rmSync(`${s.file}.${s.files}`, { force: true }); } catch { /* none */ }
    for (let i = s.files - 1; i >= 1; i--) {
      const from = `${s.file}.${i}`;
      if (fs.existsSync(from)) fs.renameSync(from, `${s.file}.${i + 1}`);
    }
    fs.renameSync(aside, `${s.file}.1`);
  } catch { /* a rotated copy is held open; the aside file is picked up next time */ }
  try { s.size = fs.statSync(s.file).size; } catch { s.size = 0; }
}

/** Redact (and cap) every string leaf of a value; Errors become plain fields. */
function scrub(v: unknown, depth: number): unknown {
  if (typeof v === 'string') return redactLine(v);
  if (typeof v === 'bigint') return String(v);
  if (v instanceof Error) return scrub(errFields(v), depth + 1);
  if (!v || typeof v !== 'object' || depth > 8) return typeof v === 'object' && v ? '[deep]' : v;
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => scrub(x, depth + 1));
  const o: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) o[k] = scrub(x, depth + 1);
  return o;
}

function errFields(e: unknown) {
  if (e instanceof Error) return { name: e.name, message: e.message, ...(e.stack ? { stack: e.stack.split('\n').slice(0, 12).join('\n') } : {}), ...((e as NodeJS.ErrnoException).code ? { code: (e as NodeJS.ErrnoException).code } : {}) };
  return { message: String(e) };
}

export function write(level: Level, component: string, msg: string, fields?: Record<string, unknown>) {
  if (RANK[level] < RANK[minLevel]) return;
  let line: string;
  try {
    // Redact every string BEFORE serialising: JSON escaping would hide a secret containing quotes or backslashes.
    const rec: Record<string, unknown> = { ts: new Date().toISOString(), level, component, msg: redactLine(msg), pid: process.pid };
    if (fields) for (const [k, v] of Object.entries(fields)) rec[k] = scrub(v instanceof Error ? errFields(v) : v, 0);
    line = JSON.stringify(rec);
    // Too long: keep only the header and the (already redacted) message, so every line still parses.
    if (line.length > MAX_LINE) line = JSON.stringify({ ts: rec.ts, level, component, msg: redactLine(String(msg)).slice(0, 2000), pid: process.pid, cut: true });
  } catch { return; }
  const s = sink;
  if (!s) { try { process.stderr.write(line + '\n'); } catch { /* closed */ } return; }
  try {
    if (s.size + line.length + 1 > s.maxBytes && s.size > 0) rotate(s);
    fs.appendFileSync(s.file, line + '\n');
    s.size += Buffer.byteLength(line) + 1;
  } catch { dropped++; }
  if (s.mirror) { try { process.stderr.write(line + '\n'); } catch { /* closed */ } }
}
/** Shorthand for the former `console.error('[component] msg', err)` call sites. */
export function logError(component: string, msg: string, err?: unknown) {
  write('error', component, msg, err === undefined ? undefined : { err: err instanceof Error ? err : String(err) });
}
/** Lines that could not be written (disk full, permissions). */
export const droppedLines = () => dropped;

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}
export function logger(component: string): Logger {
  return {
    debug: (m, f) => write('debug', component, m, f),
    info: (m, f) => write('info', component, m, f),
    warn: (m, f) => write('warn', component, m, f),
    error: (m, f) => write('error', component, m, f),
  };
}

/**
 * Daemon only: console.* becomes structured entries (component from a leading "[name]" tag), so dependencies and
 * modules that still use console never write unstructured text to stdout.
 */
export function captureConsole() {
  const mk = (level: Level) => (...args: unknown[]) => {
    const errs = args.filter((a) => a instanceof Error) as Error[];
    let msg = format(...args.map((a) => (a instanceof Error ? a.message : a)));
    let component = 'console';
    const m = /^\s*(?:\S+Z\s+)?\[([\w.-]{1,40})\]\s*/.exec(msg);
    if (m) { component = m[1]; msg = msg.slice(m[0].length); }
    write(level, component, msg, errs.length ? { err: errs[0] } : undefined);
  };
  console.log = mk('info');
  console.info = mk('info');
  console.debug = mk('debug');
  console.warn = mk('warn');
  console.error = mk('error');
}

/** Read and filter log lines (newest last). Non-JSON lines are skipped. */
export function readLogLines(file: string, o: { tail?: number; level?: Level; component?: string; sinceMs?: number } = {}): Record<string, unknown>[] {
  const tail = Math.max(1, Math.min(10_000, o.tail ?? 200));
  const out: Record<string, unknown>[] = [];
  // newest file first: server.log, then .1, .2 ... until we have enough
  const files = [file, ...Array.from({ length: 50 }, (_, i) => `${file}.${i + 1}`)].filter((f) => fs.existsSync(f));
  for (const f of files) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const lines = text.split(/\r?\n/).filter(Boolean);
    const batch: Record<string, unknown>[] = [];
    for (const l of lines) {
      let j: any;
      try { j = JSON.parse(l); } catch { continue; }
      if (!j || typeof j !== 'object') continue;
      if (o.level && RANK[j.level as Level] < RANK[o.level]) continue;
      if (o.component && j.component !== o.component) continue;
      if (o.sinceMs && Date.parse(j.ts) < o.sinceMs) continue;
      batch.push(j);
    }
    out.unshift(...batch);
    if (out.length >= tail) break;
  }
  return out.slice(-tail);
}
