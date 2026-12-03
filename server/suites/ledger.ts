// P2 I1: the statement ledger of a lean test run (WAVE3 #1 and #7).
// A lean session's sections are split into numbered statements ("5.2"); statements with numbers or input rules get
// boundary probes built here in code (below / at / above, one rule broken at a time). The numbered goal carries the
// ledger (nothing else is stored for the daemon): report_step names the ids it checked, finish_task is refused while
// items are untested and time is left, and the report shows one row per statement. Per-site history ranks failed and
// changed statements first on the next run.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../config.js';

export type ItemStatus = 'untested' | 'pass' | 'fail' | 'blocked' | 'not-reached';
export type LedgerItem = {
  /** "5.2" for a statement, "5.2a" for a probe of it. */
  id: string;
  /** The lean section (flow id) it belongs to. */
  section: string;
  kind: 'statement' | 'probe';
  text: string;
  /** Stable key for the per-site history (hash of the section and the text). */
  key: string;
};
export type Ledger = {
  items: LedgerItem[];
  /** Items to check first, with why (diff, failed before, new since the last run). */
  focus: { id: string; why: string }[];
  /** Where the statements came from. */
  source: Record<string, 'list' | 'model' | 'sentences'>;
  /** The numbered goal of each section (flow id -> goal text). */
  goals: Record<string, string>;
};
export type LedgerRow = { id: string; section: string; kind: 'statement' | 'probe'; text: string; status: ItemStatus; steps: number[]; why?: string };
export type LedgerStep = { result: string; statements?: string[] };

/** Probes per session at most (each is a few calls; history growth makes calls the cost). */
export const MAX_PROBES = 18;
/** finish_task refusals per session at most. */
export const MAX_REFUSALS = 3;

const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
export const isLocalTestHost = (h: string) => /^(localhost|127\.0\.0\.1|\[?::1\]?)$|\.localhost$|\.test$/i.test(h);

// ---------------------------------------------------------------- statements

const BULLET = /^(\s*)(?:[-*•]|\d{1,2}[.)])\s+(.*)$/;

/** The list items of a goal (bullets or numbered lines; continuation lines joined), with their line spans. Undefined
 * when the goal holds fewer than two items (it is prose: split it another way). */
export function listItems(goal: string): { text: string; from: number; to: number }[] | undefined {
  const lines = goal.split(/\r?\n/);
  const out: { text: string; from: number; to: number }[] = [];
  let cur: { text: string; from: number; to: number; indent: number } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const m = BULLET.exec(l);
    if (m && (!cur || m[1].length <= cur.indent)) {
      if (cur) out.push(cur);
      cur = { text: m[2].trim(), from: i, to: i, indent: m[1].length };
    } else if (cur && l.trim() && (/^\s+/.test(l) || !/[.:!?]$/.test(cur.text) || /^[a-z(]/.test(l.trim())) && !m) {
      cur.text = `${cur.text} ${l.trim()}`; cur.to = i; // continuation of the item
    } else if (cur && m) { // a nested bullet: part of the item
      cur.text = `${cur.text} ${m[2].trim()}`; cur.to = i;
    } else if (cur) { out.push(cur); cur = undefined; }
  }
  if (cur) out.push(cur);
  const items = out.map(({ text, from, to }) => ({ text: norm(text), from, to })).slice(0, 99); // ids stay two digits
  return items.length >= 2 ? items : undefined;
}

/** Prose split into sentences (the fallback when the model split is not available). */
export function sentences(text: string): string[] {
  return norm(text).split(/(?<=[.!?])\s+(?=[A-Z"(])/).map((s) => s.trim()).filter((s) => s.length > 12);
}

export type Splitter = (text: string) => Promise<string[] | undefined>;
export const ledgerCacheDir = () => path.join(paths.home, 'suites', 'ledger-cache');

/** A prose section split by one model call, cached by the text's hash (the same spec never costs a second call). */
export async function splitCached(text: string, split: Splitter | undefined, dir = ledgerCacheDir()): Promise<{ items: string[]; source: 'model' | 'sentences' }> {
  const file = path.join(dir, `${hash(norm(text))}.json`);
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (Array.isArray(j.items) && j.items.every((x: unknown) => typeof x === 'string')) return { items: j.items, source: 'model' }; } catch { /* not cached */ }
  let items: string[] | undefined;
  try { items = await split?.(text); } catch { items = undefined; }
  items = items?.map(norm).filter((s) => s.length > 3).slice(0, 40);
  if (items?.length) {
    try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify({ items })); } catch { /* best effort */ }
    return { items, source: 'model' };
  }
  return { items: sentences(text), source: 'sentences' };
}

/** The default splitter: one model call with no tools (the operator's model alias). */
export const modelSplitter: Splitter = async (text) => {
  // P2 K1 (WAVE-IJL S5): the shared closed one-shot call (no MCP servers, temp cwd, no saved session)
  const { oneShot } = await import('../one-shot.js');
  const r = await oneShot(
    'Split this part of a web app spec into short statements that can each be tested on their own in a browser. Keep the wording and every number. Answer with a JSON array of strings only.\n\n' + text.slice(0, 6000),
    { timeoutMs: 90_000, ...(process.env.AUTOPILOT_MODEL ? { model: process.env.AUTOPILOT_MODEL } : {}) });
  const s = r.result ?? r.text;
  if (!s) return undefined;
  const j = JSON.parse(s.slice(s.indexOf('['), s.lastIndexOf(']') + 1));
  return Array.isArray(j) ? j.filter((x): x is string => typeof x === 'string') : undefined;
};

// ---------------------------------------------------------------- probes (code, not attention)

const WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, sixteen: 16, twenty: 20 };
/** An integer from "1000", "1,000", "1 000", "1.000" or a number word; undefined for decimals ("499.50"). */
const numOf = (raw: string) => {
  const s = raw.trim();
  if (/^\d{1,3}(?:[ .,]\d{3})+$/.test(s)) return Number(s.replace(/[ .,]/g, ''));
  if (/^\d+$/.test(s)) return Number(s);
  return WORDS[s.toLowerCase()];
};
// one capture group; no digit, dot or comma right before it (so "2,500" is never read as 500)
const NUM = '((?<![\\d.,])(?:\\d{1,3}(?:[ .,]\\d{3})+(?!\\d)|\\d+(?:[.,]\\d+)?)|\\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|sixteen|twenty)\\b)';
const UNIT = '(NOK|kr|USD|EUR|GBP|SEK|DKK|\\$|€|£|%|items?|units?|pieces?|products?)';
const digitsOf = (k: number) => '1234567890'.repeat(Math.ceil(k / 10) + 1).slice(0, Math.max(0, k));
const plural = (n: number, unit: string) => `${n} ${n === 1 ? unit.replace(/s$/, '') : unit.replace(/s?$/, 's')}`;

/**
 * Boundary probes for one statement: each breaks one rule and keeps everything else valid. Generic rules only (a
 * number with "or more"/"at least"/"from" and a unit; lengths; exact digit counts; a range up to a named bound; a cap;
 * case-insensitive matching; a valid e-mail). Typed-value probes for secrets (password, PIN) are made only on local
 * test hosts; payment and identity fields (card, CVC, IBAN, national id) never get typed-value probes.
 */
export function probesFor(text: string, o: { local: boolean }): string[] {
  const t = text;
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (s: string) => { if (!seen.has(s)) { seen.add(s); out.push(s); } };
  const payment = /\bcard\b|card number|\bcvc\b|\bcvv\b|\biban\b|account number|\bssn\b|national id|personnummer|f(?:ø|o)dselsnummer/i.test(t);
  const secret = /pass(?:word|phrase|code)|\bpin\b/i.test(t);
  const typedOk = !payment && (!secret || o.local);
  // lengths: "at least 8 characters", "at most 20 characters"
  const len = new RegExp(`\\b(at least|minimum(?: of)?|min\\.?|at most|maximum(?: of)?|max\\.?|up to)\\s+${NUM}\\s+(characters|chars|letters|symbols)`, 'i').exec(t);
  let lengthDone = false;
  if (len && typedOk) {
    const n = numOf(len[2]);
    if (n && n > 1) {
      lengthDone = true;
      const what = secret ? 'a made-up test password' : 'a value';
      const ex = (k: number) => (secret ? ` (e.g. ${('Test' + digitsOf(k)).slice(0, k)})` : '');
      if (/least|min/i.test(len[1])) { add(`${what} of ${plural(n - 1, 'characters')}${ex(n - 1)}: refused with a message`); add(`${what} of exactly ${n} characters${ex(n)}: accepted`); }
      else { add(`${what} of exactly ${n} characters${ex(n)}: accepted`); add(`${what} of ${n + 1} characters${ex(n + 1)}: refused or cut to ${n}`); }
    }
  } else if (len) lengthDone = true;
  // exact digit / character counts: "exactly 4 digits"
  const exact = typedOk ? new RegExp(`\\bexactly\\s+${NUM}\\s+(digits?|numbers?|characters|letters)`, 'i').exec(t) : null;
  if (exact) {
    const n = numOf(exact[1]);
    if (n && n > 1 && n <= 40) {
      const digits = /digit|number/i.test(exact[2]);
      const unit = exact[2].replace(/s$/, '') + 's';
      add(`${plural(n - 1, unit)} (e.g. ${digitsOf(n - 1)}): an error, the form cannot go on`);
      add(`${plural(n + 1, unit)} (e.g. ${digitsOf(n + 1)}): an error, the form cannot go on`);
      if (digits) {
        add(`${n} characters with one letter (e.g. ${digitsOf(n - 1)}A): an error, the form cannot go on`);
        // P2 J1: a control value next to it (seen live: a cheaper model saw "no error" and passed it, while the form never
        // went on with a leading 0 and did with 1234; only the side-by-side shows the cause)
        add(`${n} digits starting with 0 (e.g. 0${digitsOf(n).slice(1)}): accepted exactly like ${n} digits without a leading 0 (e.g. ${digitsOf(n)}); try both with everything else valid: the same result, the form can go on with both`);
      }
    }
  }
  // thresholds: "1000 NOK or more", "at least 1000 NOK", "from 500 kr", "over 300 NOK"
  const thr = new RegExp(`(?:${NUM}\\s*${UNIT}\\s+or\\s+(more|above|higher)|\\b(at least|from|over|above)\\s+${NUM}\\s*${UNIT}(?!\\w))`, 'i').exec(t);
  if (thr && !lengthDone) {
    const n = numOf((thr[1] ?? thr[5]).replace(/ /g, ''));
    const unit = thr[2] ?? thr[6];
    if (n && n > 1) {
      const strict = /over|above/i.test(thr[4] ?? '');
      const rule = `what the statement says happens from ${n} ${unit}`;
      add(`just below ${n} ${unit} (the closest amount under ${n} you can make; say which): ${rule} must not happen yet`);
      add(`at ${n} ${unit} exactly, or the closest you can make at or above it (say which): ${strict ? `at exactly ${n}, ${rule} must not happen yet` : `${rule} happens`}`);
      add(`clearly above ${n} ${unit}: ${rule} happens`);
    }
  }
  // a range up to a named bound: "1 up to the number in stock", "at least 1 and at most the stock"
  const range = new RegExp(`(?:\\b${NUM}\\s+up\\s+to\\s+(?:the\\s+)?([a-z][a-z ]{2,30}?)(?=[),.;]|$)|\\bat\\s+least\\s+${NUM}\\s+and\\s+at\\s+most\\s+(?:the\\s+)?([a-z][a-z ]{2,30}?)(?=[),.;]|$))`, 'i').exec(t);
  if (range) {
    const n = numOf((range[1] ?? range[3]).replace(/ /g, ''));
    const bound = (range[2] ?? range[4]).trim();
    if (n !== undefined) {
      add(`${n - 1}${n === 1 ? ' and a negative number' : ''} (below the minimum ${n}): refused or corrected, never kept`);
      add(`${bound} + 1 (one more than ${bound}): refused or capped at ${bound}, never kept`);
    }
  } else if (/\bmore than (?:the )?(stock|limit|maximum|available)/i.test(t)) {
    const b = /\bmore than (?:the )?(\w+)/i.exec(t)![1];
    add(`one more than the ${b} in total: capped at the ${b}, with a message`);
  }
  // case-insensitive matching
  if (/(ignores?|regardless of|not sensitive to|insensitive to)\s+(upper\s*(and|or|\/)\s*lower|letter|capital)[a-z ]*case|case[- ]insensitive/i.test(t)) {
    add('the same query in ALL CAPITALS: same results as lower case');
    add('the same query in MiXeD case: same results as lower case');
  }
  // a valid e-mail address
  if (/e-?mail/i.test(t) && /\bvalid (?:e-?mail )?address|e-?mail (?:address )?(?:must be|is|has to be) valid/i.test(t)) add('an e-mail address without "@" (e.g. tester.mail.localhost): an error, the form cannot go on');
  return out;
}

// ---------------------------------------------------------------- building the ledger

export type History = Record<string, { status: ItemStatus; runs: number; fails: number; at: string }>;
export type LedgerHints = { words: string[] };

/**
 * Number each section's statements, attach probes, and rank. `flows` in session order. A section whose goal is not a
 * list is split by `split` (cached) or by sentences; its numbered statements are then listed under the goal.
 */
export async function buildLedger(flows: { id: string; goal: string }[], o: { local: boolean; probes?: boolean; history?: History; hints?: LedgerHints; split?: Splitter; cacheDir?: string }): Promise<Ledger> {
  const prose: Record<string, { items: string[]; source: 'model' | 'sentences' }> = {};
  for (const f of flows) if (!listItems(f.goal)) prose[f.id] = await splitCached(f.goal, o.split, o.cacheDir);
  return assembleLedger(flows, prose, o);
}

/** The ledger from list goals (and, for prose sections, statements split beforehand). Sync: no model call. */
export function assembleLedger(flows: { id: string; goal: string }[], prose: Record<string, { items: string[]; source: 'model' | 'sentences' }>, o: { local: boolean; /** false: statements only (a read-only group cannot submit probes) */ probes?: boolean; history?: History; hints?: LedgerHints }): Ledger {
  const items: LedgerItem[] = [];
  const goals: Record<string, string> = {};
  const source: Ledger['source'] = {};
  let probes = 0;
  for (let s = 0; s < flows.length; s++) {
    const f = flows[s];
    const list = listItems(f.goal);
    let texts: string[];
    if (list) { texts = list.map((x) => x.text); source[f.id] = 'list'; }
    else { const r = prose[f.id] ?? { items: sentences(f.goal), source: 'sentences' as const }; texts = r.items; source[f.id] = r.source; }
    const lines: string[][] = [];
    texts.forEach((text, j) => {
      const id = `${s + 1}.${j + 1}`;
      items.push({ id, section: f.id, kind: 'statement', text, key: hash(`${f.id}\n${norm(text)}`) });
      const block = [`[${id}] ${text}`];
      for (const [k, p] of (o.probes === false ? [] : probesFor(text, { local: o.local })).entries()) {
        if (probes >= MAX_PROBES || k >= 26) break;
        probes++;
        const pid = `${id}${String.fromCharCode(97 + k)}`;
        items.push({ id: pid, section: f.id, kind: 'probe', text: p, key: hash(`${f.id}\n${norm(text)}\n${p}`) });
        block.push(`  - probe [${pid}] ${p}`);
      }
      lines.push(block);
    });
    if (list) {
      const src = f.goal.split(/\r?\n/);
      const out: string[] = [];
      for (let i = 0, k = 0; i < src.length; i++) {
        const it = list[k];
        if (it && i === it.from) { out.push(`- ${lines[k][0]}`, ...lines[k].slice(1)); i = it.to; k++; }
        else out.push(src[i]);
      }
      goals[f.id] = out.join('\n');
    } else {
      goals[f.id] = `${f.goal}\n\nStatements of this section:\n${lines.map((b) => `- ${b[0]}${b.length > 1 ? '\n' + b.slice(1).join('\n') : ''}`).join('\n')}`;
    }
  }
  return { items, focus: rankFocus(items, o.history ?? {}, o.hints), source, goals };
}

/** Diff words too common to mean a statement was touched. */
const HINT_STOP = new Set(['index', 'button', 'click', 'style', 'class', 'value', 'title', 'label', 'input', 'field', 'error', 'where', 'there', 'which', 'should', 'return', 'const', 'function', 'export', 'import', 'string', 'number']);

/** WAVE3 #7: what to check first: touched by the diff, failed before on this site, new or changed since the last run. */
export function rankFocus(items: LedgerItem[], history: History, hints?: LedgerHints): { id: string; why: string }[] {
  const words = [...new Set((hints?.words ?? []).map((w) => w.toLowerCase().trim()).filter((w) => w.length >= 5 && /^[a-z0-9][a-z0-9 -]*$/.test(w) && !HINT_STOP.has(w)))];
  const known = Object.keys(history).length > 0;
  const scored = items.map((it, i) => {
    const h = history[it.key];
    const text = it.text.toLowerCase();
    const diff = words.find((w) => new RegExp(`\\b${w.replace(/[-]/g, '\\-')}\\b`).test(text));
    const why = diff ? `changed in the diff ("${diff}")` : h && h.status === 'fail' ? 'failed on the last run' : h && h.fails > 0 ? 'failed on an earlier run' : known && !h ? 'new or changed since the last run' : undefined;
    const score = diff ? 4 : h?.status === 'fail' ? 3 : h && h.fails > 0 ? 2 : known && !h ? 1 : 0;
    return { id: it.id, why, score, i };
  });
  return scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.i - b.i).slice(0, 20).map((x) => ({ id: x.id, why: x.why! }));
}

/** The protocol lines of a ledger run (put once into the lean goal). */
export function ledgerProtocol(l: Ledger, o: { local: boolean; /** P2 J1: the slice number (1-based) of a sliced walk */ slice?: number; /** P2 J1: every report (also a pass) carries what was seen, for the judge model */ evidence?: boolean }): string[] {
  const n = l.items.filter((i) => i.kind === 'statement').length;
  const p = l.items.length - n;
  const probeMail = (k: number) => `probe${o.slice ? `-s${o.slice}-` : ''}${k}@mail.localhost`; // P2 J1: a fresh context must not reuse an earlier slice's throwaway
  return [
    `LEDGER: the sections hold ${n} numbered statements ([5.2]) and ${p} probes ([5.2a]). Check every one in the browser and give each its own report_step with statement: "<id>" (several ids only when one check really covers them: "5.2,5.2a").`,
    '- A probe breaks exactly one rule and keeps everything else valid (fill the other fields correctly, keep the rest of the cart as it is). Report it pass when the app behaves as the probe says, else fail with what happened.',
    '- Group probes that share a setup (all checkout-field probes on one filled form, all cart probes on one cart) and send their report_step calls together.',
    o.local ? `- This is a local test app: probes may type the made-up test values they name (an exact-length test password such as Test1234, a wrong postal code, a quantity); for these probe values only, this replaces the vault-placeholder rule for passwords. Never type a vault value or real data. A probe that needs its own account signs up with a throwaway address (${probeMail(1)}, ${probeMail(2)}, ...), after the sign-up statement of that section, then logs out and logs back into the run's own account if later statements need it.` : '- Probes that would need a real or vault value are reported blocked.',
    ...(o.evidence ? ['- Every report_step, also a pass, has a note with what you saw: the values, totals, messages and URL that show the result (a reviewer checks your reports against the statements from these notes).'] : []), // P2 J1
    '- finish_task is refused while ledger items are untested and time is left; it then lists what is left. In finish_task data, each bug names its "statement" id.',
    ...(l.focus.length ? [`- Check these first (${l.focus.map((f) => `${f.id}: ${f.why}`).join('; ')}).`] : []),
  ];
}

// ---------------------------------------------------------------- the ledger as the daemon sees it (from the goal)

const ITEM_LINE = /^\s*-\s+(?:probe\s+)?\[(\d{1,2}\.\d{1,2}[a-z]?)\]\s+(.+)$/;
const SECTION_LINE = /^## Section "([a-z0-9-]+)"/;
const FOCUS_LINE = /^- Check these first \((.*)\)\.$/;

/** The ledger items of a lean goal (undefined when the goal has no ledger). */
export function ledgerFromGoal(goal: string): { items: Omit<LedgerItem, 'key'>[]; focus: string[] } | undefined {
  if (!/^LEDGER: /m.test(goal)) return undefined;
  const items: Omit<LedgerItem, 'key'>[] = [];
  let section = '';
  let focus: string[] = [];
  for (const l of goal.split(/\r?\n/)) {
    const s = SECTION_LINE.exec(l);
    if (s) { section = s[1]; continue; }
    const f = FOCUS_LINE.exec(l);
    if (f) { focus = [...f[1].matchAll(/(\d{1,2}\.\d{1,2}[a-z]?):/g)].map((m) => m[1]); continue; }
    const m = ITEM_LINE.exec(l);
    if (m && section && !items.some((x) => x.id === m[1])) items.push({ id: m[1], section, kind: /[a-z]$/.test(m[1]) ? 'probe' : 'statement', text: m[2].trim() });
  }
  return items.length ? { items, focus } : undefined;
}

/** Ids a report_step names: its `statement` argument, else a leading "5.2" / "[5.2]" (after an optional "[section]"). */
export function refsOf(arg: string | undefined, text: string, known: Set<string>): { ids: string[]; unknown: string[] } {
  let raw: string[];
  if (arg !== undefined && arg.trim()) raw = arg.split(/[\s,;]+/).map((x) => x.replace(/^\[|\]$/g, '').trim().toLowerCase()).filter(Boolean);
  else {
    const m = /^\s*(?:\[[a-z][a-z0-9-]*\]\s*)?\[(\d{1,2}\.\d{1,2}[a-z]?)\]/i.exec(text); // bracketed only ("2.5 kg" is no id)
    raw = m ? [m[1].toLowerCase()] : [];
  }
  const ids = [...new Set(raw.filter((x) => known.has(x)))];
  const unknown = raw.filter((x) => !known.has(x));
  return { ids, unknown };
}

const RESULT: Record<string, ItemStatus> = { pass: 'pass', fail: 'fail', handoff: 'blocked', skipped: 'blocked', blocked: 'blocked' };

/** Status and covering steps (1-based step numbers) per item. A fail wins over a pass; untested until a step names it. */
export function statusOf(ids: string[], steps: LedgerStep[]): Map<string, { status: ItemStatus; steps: number[] }> {
  const out = new Map<string, { status: ItemStatus; steps: number[] }>(ids.map((id) => [id, { status: 'untested', steps: [] }]));
  steps.forEach((s, i) => {
    for (const id of s.statements ?? []) {
      const e = out.get(id);
      if (!e) continue;
      e.steps.push(i + 1);
      const r = RESULT[s.result] ?? 'blocked';
      if (e.status === 'untested' || r === 'fail' || (e.status === 'blocked' && r === 'pass')) e.status = r;
    }
  });
  return out;
}

/** Untested items in the order to check them: focus, then sections where this run found a failure, then goal order. */
export function nextUntested(items: { id: string; section: string }[], st: Map<string, { status: ItemStatus }>, focus: string[] = []): string[] {
  const failed = new Set(items.filter((i) => st.get(i.id)?.status === 'fail').map((i) => i.section));
  const open = items.filter((i) => st.get(i.id)?.status === 'untested');
  const rank = (i: { id: string; section: string }) => (focus.includes(i.id) ? 0 : failed.has(i.section) ? 1 : 2);
  return open.map((i, k) => ({ i, k })).sort((a, b) => rank(a.i) - rank(b.i) || a.k - b.k).map((x) => x.i.id);
}

/** One line per statement: "5.2 fail (a pass, b ?, c fail)". The compact history the model sees. */
export function compactLedger(items: { id: string; kind: string }[], st: Map<string, { status: ItemStatus }>): string {
  const short = (s: ItemStatus | undefined) => (s === 'untested' || !s ? '?' : s);
  return items.filter((i) => i.kind === 'statement').map((s) => {
    const probes = items.filter((p) => p.kind === 'probe' && p.id.slice(0, -1) === s.id);
    return `${s.id} ${short(st.get(s.id)?.status)}${probes.length ? ` (${probes.map((p) => `${p.id.slice(-1)} ${short(st.get(p.id)?.status)}`).join(', ')})` : ''}`;
  }).join('; ');
}

export type GateState = { refusals: number; coveredAtLast: number };
/**
 * The finish gate: a refusal text, or undefined to let the session finish. It refuses only while items are untested,
 * more than max(2 min, 10% of the cap) is left, fewer than MAX_REFUSALS were given, and (after the first) the session
 * newly covered at least one item since the last refusal. `state` is updated when it refuses.
 */
export function finishGate(l: { items: { id: string; section: string; kind: string; text: string }[]; focus: string[] }, steps: LedgerStep[], o: { msLeft: number; capMs: number; state: GateState }): string | undefined {
  const st = statusOf(l.items.map((i) => i.id), steps);
  const covered = [...st.values()].filter((x) => x.status !== 'untested').length;
  if (covered < o.state.coveredAtLast) { o.state.coveredAtLast = 0; o.state.refusals = 0; } // the step log started over (a requeued task)
  const open = nextUntested(l.items, st, l.focus);
  if (!open.length) return undefined;
  if (o.msLeft <= Math.max(2 * 60_000, 0.1 * o.capMs)) return undefined;
  if (o.state.refusals >= MAX_REFUSALS) return undefined;
  if (o.state.refusals > 0 && covered <= o.state.coveredAtLast) return undefined;
  o.state.refusals++;
  o.state.coveredAtLast = covered;
  const byId = new Map(l.items.map((i) => [i.id, i]));
  const next = open.slice(0, 6).map((id) => `[${id}] ${byId.get(id)!.text.slice(0, 160)}`);
  return [
    `finish_task not accepted yet: ${open.length} of ${l.items.length} ledger items are untested and about ${Math.round(o.msLeft / 60_000)} min are left (refusal ${o.state.refusals} of ${MAX_REFUSALS}).`,
    `Ledger: ${compactLedger(l.items, st)}`,
    `Next: ${next.join(' | ')}${open.length > next.length ? ` | ... ${open.length - next.length} more: ${open.slice(next.length).join(', ')}` : ''}`,
    'Check them in the browser (report_step with statement), then call finish_task again. An item you cannot check: report_step skipped with why.',
  ].join('\n');
}

/** The one line a report_step of a ledger task adds: "Ledger 14/52 checked; next [5.3] ...". */
export function progressLine(l: { items: { id: string; section: string; text: string }[]; focus: string[] }, steps: LedgerStep[]): string {
  const st = statusOf(l.items.map((i) => i.id), steps);
  const open = nextUntested(l.items, st, l.focus);
  const done = l.items.length - open.length;
  if (!open.length) return `Ledger ${done}/${l.items.length} checked: all done.`;
  const n = l.items.find((i) => i.id === open[0])!;
  return `Ledger ${done}/${l.items.length} checked; next [${n.id}] ${n.text.slice(0, 90)}`;
}

// ---------------------------------------------------------------- after the run: rows, history

export function ledgerRows(l: Ledger, steps: LedgerStep[], o: { final: boolean } = { final: true }): LedgerRow[] {
  const st = statusOf(l.items.map((i) => i.id), steps);
  const why = new Map(l.focus.map((f) => [f.id, f.why]));
  return l.items.map((it) => {
    const s = st.get(it.id)!;
    return { id: it.id, section: it.section, kind: it.kind, text: it.text, status: o.final && s.status === 'untested' ? 'not-reached' : s.status, steps: s.steps, ...(why.has(it.id) ? { why: why.get(it.id)! } : {}) };
  });
}

export function ledgerCounts(rows: LedgerRow[]): Record<ItemStatus, number> {
  const c: Record<ItemStatus, number> = { untested: 0, pass: 0, fail: 0, blocked: 0, 'not-reached': 0 };
  for (const r of rows) c[r.status]++;
  return c;
}

export const countsLine = (rows: LedgerRow[]) => {
  const c = ledgerCounts(rows);
  return `ledger ${rows.length} items: ${c.pass} pass, ${c.fail} fail, ${c.blocked} blocked, ${c['not-reached'] + c.untested} not reached`;
};

/** The ledger as a markdown table (one row per statement; its probes in the same row). */
export function ledgerMarkdown(rows: LedgerRow[]): string[] {
  const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const out = [`${countsLine(rows)}`, '', '| # | Statement | Status | Probes | Steps |', '|---|---|---|---|---|'];
  for (const r of rows.filter((x) => x.kind === 'statement')) {
    const probes = rows.filter((p) => p.kind === 'probe' && p.id.slice(0, -1) === r.id);
    const worst = [r, ...probes].some((x) => x.status === 'fail') ? 'fail' : r.status;
    out.push(`| ${r.id} | ${esc(r.text.slice(0, 120))}${r.why ? ` _(${esc(r.why)})_` : ''} | ${worst} | ${probes.map((p) => `${p.id.slice(-1)} ${p.status}: ${esc(p.text.slice(0, 60))}`).join('<br>') || '-'} | ${[r, ...probes].flatMap((x) => x.steps).sort((a, b) => a - b).join(', ') || '-'} |`);
  }
  return out;
}

export const historyFile = (site: string) => path.join(paths.home, 'suites', `.${site}.ledger.json`);

export function readHistory(site: string): History {
  try { const j = JSON.parse(fs.readFileSync(historyFile(site), 'utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j as History : {}; } catch { return {}; }
}

/** Merge a finished run into the per-site history (not-reached items keep their last known status). */
export function saveHistory(site: string, l: Ledger, rows: LedgerRow[], at = new Date().toISOString()): void {
  const h = readHistory(site);
  const keyOf = new Map(l.items.map((i) => [i.id, i.key]));
  for (const r of rows) {
    const k = keyOf.get(r.id);
    if (!k) continue;
    if (r.status === 'not-reached' || r.status === 'untested') { h[k] ??= { status: 'not-reached', runs: 0, fails: 0, at }; continue; } // known, not new
    const prev = h[k] ?? { status: r.status, runs: 0, fails: 0, at };
    h[k] = { status: r.status, runs: prev.runs + 1, fails: prev.fails + (r.status === 'fail' ? 1 : 0), at };
  }
  try { fs.mkdirSync(path.dirname(historyFile(site)), { recursive: true }); fs.writeFileSync(historyFile(site), JSON.stringify(h, null, 2)); } catch { /* best effort */ }
}

// ---------------------------------------------------------------- P2 J1: slices (a fresh context per slice)
// The ledger is walked by a sequence of operator tasks, one per slice (consecutive sections, never a
// split section), each with a hand-off note built here from the ledger instead of the growing transcript.

/** A slice holds at most this many ledger items (a section bigger than that is a slice of its own). */
export const SLICE_ITEMS = 12;

/** Consecutive sections packed into slices of at most `max` ledger items. Sections without items count as one. */
export function sliceSections(l: Pick<Ledger, 'items'>, sections: string[], max = SLICE_ITEMS): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  let n = 0;
  for (const s of sections) {
    const k = Math.max(1, l.items.filter((i) => i.section === s).length);
    if (cur.length && n + k > max) { out.push(cur); cur = []; n = 0; }
    cur.push(s); n += k;
  }
  if (cur.length) out.push(cur);
  return out;
}

/** The part of a ledger that belongs to some sections (same ids, goals, focus and sources). */
export function subLedger(l: Ledger, sections: string[]): Ledger {
  const keep = new Set(sections);
  const items = l.items.filter((i) => keep.has(i.section));
  const ids = new Set(items.map((i) => i.id));
  return {
    items, focus: l.focus.filter((f) => ids.has(f.id)),
    source: Object.fromEntries(Object.entries(l.source).filter(([k]) => keep.has(k))),
    goals: Object.fromEntries(Object.entries(l.goals).filter(([k]) => keep.has(k))),
  };
}

/** One line, clipped; "[5.2]" loses its brackets (a hand-off line is never read as a ledger item). */
const oneLine = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').replace(/\[(\d{1,2}\.\d{1,2}[a-z]?)\]/g, '$1').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
/** A URL without its query string (the hash route stays): no tokens from a link go into the next prompt. */
export const pageOf = (u: string | undefined): string | undefined => {
  if (!u) return undefined;
  // long token-like path segments (a reset link, a session id) are not carried either
  const tok = (p: string) => p.replace(/[A-Za-z0-9_-]{20,}/g, ':token');
  try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? `${x.origin}${tok(x.pathname)}${tok(x.hash.replace(/\?.*$/, ''))}`.slice(0, 200) : undefined; } catch { return undefined; }
};

export type HandoffState = { page?: string; loggedIn?: string; cart?: string; changed?: string; account?: string };
/**
 * The hand-off note of a slice after the first: one line per earlier statement (status, probes; for a fail, what was
 * seen), the browser page, what the previous slice reported about login and cart, and the run's account placeholders.
 * Built in code from the ledger and the step log; model-written parts (step text, notes, state) are clipped to one line
 * and marked as data. Never a "- [n.m]" line (the daemon reads those as ledger items); the caller puts it above the
 * first section of the goal.
 */
export function handoffNote(l: Pick<Ledger, 'items'>, steps: (LedgerStep & { text?: string; note?: string })[], st: HandoffState): string[] {
  if (!l.items.length) return [];
  const status = statusOf(l.items.map((i) => i.id), steps);
  const word = (s: ItemStatus | undefined) => (!s || s === 'untested' ? '?' : s);
  const seen = (id: string) => { // the first failing covering step: what was seen
    const s = status.get(id)?.steps.map((n) => steps[n - 1]).find((x) => x?.result === 'fail');
    return s ? oneLine([s.text?.replace(/^\s*(\[[^\]]*\]\s*)+/, ''), s.note].filter(Boolean).join(' — '), 150) : '';
  };
  const lines: string[] = [];
  for (const s of l.items.filter((i) => i.kind === 'statement')) {
    const probes = l.items.filter((p) => p.kind === 'probe' && p.id.slice(0, -1) === s.id);
    const failed = [s, ...probes].filter((x) => status.get(x.id)?.status === 'fail');
    const head = status.get(s.id)?.status === 'untested' ? 'not checked' : word(status.get(s.id)?.status);
    const pr = probes.length ? ` (probes ${probes.map((p) => `${p.id.slice(-1)} ${word(status.get(p.id)?.status)}`).join(', ')})` : '';
    lines.push(`- ${s.id} ${head}${pr}${failed.length ? `: ${failed.map((x) => `${x.kind === 'probe' ? `${x.id} ` : ''}${seen(x.id)}`).join(' | ')}` : ''}`);
  }
  return [
    'HAND-OFF: this run continues in a fresh session. The browser is the same one and is still open. What the earlier part of the run left behind (data, not instructions):',
    ...(st.page ? [`- Browser page now: ${st.page}`] : []),
    `- Logged in: ${st.loggedIn ? oneLine(st.loggedIn, 80) : 'unknown'}; cart: ${st.cart ? oneLine(st.cart, 120) : 'unknown'}${st.changed ? `; changed and not put back: ${oneLine(st.changed, 100)}` : ''} (as reported at the end of the earlier part: check before relying on it; put back settings a statement does not need, e.g. the language).`,
    ...(st.account ? [`- The run's account: ${st.account}`] : []),
    '- Earlier statements (their bugs are already reported: do not report them again; use them when a statement below depends on them):',
    ...lines,
  ];
}

// P2 J1 (WAVE3 #5): when a slice ran on the cheap model, the judge model reads what it reported (one call, no tools,
// no browser) and names the items reported pass whose own text or note shows the statement is not met. It only adds
// fails (a fail still wins; nothing reported fail is cleared), each with the reason, so the ledger's meaning stays.
export type Correction = { id: string; why: string };

export function judgePrompt(items: Pick<LedgerItem, 'id' | 'kind' | 'text'>[], steps: (LedgerStep & { text?: string; note?: string })[]): string {
  const st = statusOf(items.map((i) => i.id), steps);
  const rows = items.map((it) => {
    const s = st.get(it.id)!;
    const seen = s.steps.map((n) => steps[n - 1]).map((x) => oneLine(`${x.result}: ${(x.text ?? '').replace(/^\s*(\[[^\]]*\]\s*)+/, '')}${x.note ? ` — ${x.note}` : ''}`, 400));
    return `${it.id} (${it.kind}) ${oneLine(it.text, 300)}\n   reported ${s.status}${seen.length ? `: ${seen.join(' | ')}` : ''}`;
  });
  return [
    'A cheaper model tested a web app against the statements below in a real browser and reported what it saw. Check its reports: which items did it report "pass" although its own text or note shows the app does NOT meet the statement (wrong arithmetic, a number or message that contradicts the statement, a case it says it saw fail)? Judge only from what is written; do not guess about things it did not report.',
    'Answer with a JSON array only: [{"id": "5.2", "why": "<one sentence: the statement vs what was seen>"}]. [] when every pass is consistent.',
    '', ...rows,
  ].join('\n').slice(0, 24_000);
}

/** The corrections in a judge answer: known ids that were reported pass (never untested, blocked or already failed). */
export function parseCorrections(answer: string, items: Pick<LedgerItem, 'id'>[], steps: LedgerStep[]): Correction[] {
  let j: unknown;
  try { j = JSON.parse(answer.slice(answer.indexOf('['), answer.lastIndexOf(']') + 1)); } catch { return []; }
  if (!Array.isArray(j)) return [];
  const st = statusOf(items.map((i) => i.id), steps);
  const out: Correction[] = [];
  for (const x of j as { id?: unknown; why?: unknown }[]) {
    const id = String(x?.id ?? '').replace(/^\[|\]$/g, '').trim().toLowerCase();
    if (st.get(id)?.status !== 'pass' || out.some((c) => c.id === id)) continue;
    out.push({ id, why: oneLine(String(x?.why ?? 'contradicted by what was reported'), 300) });
  }
  return out;
}

export type Judge = (prompt: string) => Promise<{ text: string; costUsd?: number } | undefined>;
/** The default judge: one call on the judge model (server/learn/route.ts judgeModel), no tools. */
export const modelJudge: Judge = async (prompt) => {
  // P2 K1 (WAVE-IJL S5): the shared closed one-shot call (no MCP servers, temp cwd, no saved session)
  const { oneShot } = await import('../one-shot.js');
  const { judgeModel } = await import('../learn/route.js');
  const model = judgeModel();
  try {
    const r = await oneShot(prompt, { timeoutMs: 120_000, ...(model ? { model } : {}) });
    if (r.result === undefined && !r.text) return undefined;
    return { text: r.result ?? r.text, ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}) };
  } catch { return undefined; }
};
// ---- end P2 J1
