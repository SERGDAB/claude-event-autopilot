// P2 F3: scoring for `autopilot bench bugbash` (docs/BENCHMARK.md). Pure: no I/O besides loading bugs.json.
// A finding is free text from an arm. It is credited to the seeded bug whose regex groups all match it with the most
// hits per group (ties: bugs.json order; per group, so bugs with more groups are not favoured: matcher v2). If that bug was already credited the finding is a duplicate. Everything else is
// "unconfirmed": a false alarm or a real issue nobody seeded, listed verbatim for a human to relabel.
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '../config.js';

export type Bug = { id: string; section: string; kind: string; dryRun: boolean; title: string; description: string; match: string[][] };
export type Finding = { source: 'baseline' | 'replay' | 'operator' | 'oracle' /* P2 I2 */; title: string; text: string; flow?: string };
export type Scored = Finding & { bug?: string; duplicate?: boolean; score?: number };
export type Score = {
  findings: Scored[];
  found: string[];
  /** findings credited to a new bug */
  truePositives: number;
  duplicates: number;
  unconfirmed: number;
  /** (credited + duplicates) / all findings; null when there are no findings */
  precision: number | null;
};

export const BUGS_FILE = path.join(REPO_ROOT, 'demo', 'bugbash', 'bugs.json');
export function loadBugs(file = BUGS_FILE): Bug[] {
  return (JSON.parse(fs.readFileSync(file, 'utf8')) as { bugs: Bug[] }).bugs;
}

/** Hits of `bug` on `text`: 0 when any group has no matching regex, else the number of matching regexes. */
export function bugHits(bug: Pick<Bug, 'match'>, text: string): number {
  let hits = 0;
  for (const group of bug.match) {
    const n = group.filter((r) => new RegExp(r, 'i').test(text)).length;
    if (!n) return 0;
    hits += n;
  }
  return hits;
}

/** Score findings in their order. `active` = the bug ids that were switched on (a control run passes []). */
export function scoreFindings(findings: Finding[], bugs: Bug[], active: string[]): Score {
  const on = bugs.filter((b) => active.includes(b.id));
  const credited = new Set<string>();
  const out: Scored[] = [];
  for (const f of findings) {
    const text = `${f.title}\n${f.text}`;
    let best: Bug | undefined;
    let bestHits = 0;
    for (const b of on) { const h = bugHits(b, text) / b.match.length; if (h > bestHits) { best = b; bestHits = h; } }
    if (!best) { out.push({ ...f }); continue; }
    const score = Math.round(bestHits * 100) / 100;
    if (credited.has(best.id)) { out.push({ ...f, bug: best.id, duplicate: true, score }); continue; }
    credited.add(best.id);
    out.push({ ...f, bug: best.id, score });
  }
  const duplicates = out.filter((f) => f.duplicate).length;
  const unconfirmed = out.filter((f) => !f.bug).length;
  return {
    findings: out, found: on.map((b) => b.id).filter((id) => credited.has(id)), truePositives: credited.size, duplicates, unconfirmed,
    precision: out.length ? (out.length - unconfirmed) / out.length : null,
  };
}

/** Over several runs of one arm: bugs found in every run / in at least one run. */
export function stability(runs: string[][]): { every: string[]; any: string[] } {
  if (!runs.length) return { every: [], any: [] };
  const any = [...new Set(runs.flat())];
  return { every: any.filter((id) => runs.every((r) => r.includes(id))), any };
}

/** Pull a findings list out of a model's final text: a JSON object with `bugs`, or a bare array. */
export function parseBugList(text: string | undefined): { title: string; text: string }[] {
  if (!text) return [];
  const tryParse = (s: string): unknown => { try { return JSON.parse(s); } catch { return undefined; } };
  let v: unknown = tryParse(text.trim());
  if (v === undefined) {
    const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
    if (fence) v = tryParse(fence[1].trim());
  }
  if (v === undefined) {
    const i = text.indexOf('{'); const j = text.lastIndexOf('}');
    if (i >= 0 && j > i) v = tryParse(text.slice(i, j + 1));
  }
  const list = Array.isArray(v) ? v : Array.isArray((v as { bugs?: unknown })?.bugs) ? (v as { bugs: unknown[] }).bugs : [];
  return list.filter((b): b is Record<string, unknown> => !!b && typeof b === 'object').map((b) => {
    const s = (k: string) => (typeof b[k] === 'string' ? (b[k] as string) : '');
    const title = s('title') || s('summary') || s('name');
    return { title: title.slice(0, 300), text: ['page', 'steps', 'expected', 'actual', 'description'].map((k) => s(k) && `${k}: ${s(k)}`).filter(Boolean).join('\n').slice(0, 2000) };
  }).filter((b) => b.title || b.text);
}
