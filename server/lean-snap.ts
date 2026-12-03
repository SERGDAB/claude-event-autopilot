// P2 H3: snapshot diffs for lean test runs. Playwright MCP 0.0.86 answers an action with a link to
// the page snapshot file; the model then needs a second turn (browser_snapshot) to see what happened. For a lean task,
// the operator puts the page into the action's own result instead: the whole snapshot when the page is new to the
// model, else only what changed since its last view (server/diet.ts snapshotDiff). Explicit browser_snapshot results
// are left whole and become the new base. Only files inside the browser output dir are read; the inlined text is
// redacted by the caller's redactor.
import fs from 'node:fs';
import path from 'node:path';
import { LEAN_DIFF_BELOW, LEAN_PAGE_MAX, compactYaml, interactiveYaml, snapshotDiff } from './diet.js'; // P2 J1: smaller pages

export type SnapBase = { url?: string; text: string; /** P2 J1: the model saw only the interactive view of it */ partial?: boolean };

const SNAP_SECTION = /(?:^|\n)### Snapshot\n([\s\S]*?)(?=\n### |$)/;
const LINK = /-?\s*\[Snapshot\]\(([^)]+)\)/;
const PAGE_URL = /(?:^|\n)[ \t]*-[ \t]*Page URL:[ \t]*(\S+)/;

/** Map every text block of an MCP tool output (array of blocks, {content: [...]}, or a string). */
export function mapTexts(v: unknown, f: (s: string) => string): unknown {
  if (typeof v === 'string') return f(v);
  if (Array.isArray(v)) return v.map((x) => mapTexts(x, f));
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (o.type === 'text' && typeof o.text === 'string') return { ...o, text: f(o.text) };
    if (Array.isArray(o.content)) return { ...o, content: mapTexts(o.content, f) };
  }
  return v;
}
function texts(v: unknown): string[] {
  const out: string[] = [];
  mapTexts(v, (s) => { out.push(s); return s; });
  return out;
}

/** Read a snapshot file named in a result, only if it resolves inside `dir` (the browser output dir). */
export function readSnapFile(rel: string, dir: string, home: string): string | undefined {
  if (!/\.ya?ml$/i.test(rel)) return undefined; // page snapshots only (not logs or other files in the output dir)
  let root: string;
  try { root = fs.realpathSync(dir); } catch { return undefined; }
  const cands = path.isAbsolute(rel) ? [rel] : [path.resolve(dir, rel), path.resolve(home, rel), path.resolve(dir, path.basename(rel))];
  for (const c of cands) {
    try {
      const real = fs.realpathSync(c);
      const inside = real.toLowerCase().startsWith((root + path.sep).toLowerCase());
      const st = fs.statSync(real);
      if (inside && st.isFile() && st.size < 2_000_000) return fs.readFileSync(real, 'utf8');
    } catch { /* next */ }
  }
  return undefined;
}

/**
 * The output the model sees for one browser tool result of a lean task, and the new base. `last`: the last snapshot
 * the model saw in this task. Unchanged output when the result carries no snapshot link (or the file is unreadable).
 */
export function inlineSnapshot(output: unknown, o: { last?: SnapBase; read: (rel: string) => string | undefined; redact: (s: string) => string;
  /** P2 J1: a lean walk (multi-section/slice task, never compiled by learn): pages go in compacted (compactYaml) */ compact?: boolean }): { output: unknown; last?: SnapBase } {
  const all = texts(output).join('\n');
  const url = PAGE_URL.exec(all)?.[1];
  const sec = [...all.matchAll(new RegExp(SNAP_SECTION.source, 'g'))].pop(); // the last section (page text comes earlier)
  if (!sec) return { output, ...(o.last ? { last: o.last } : {}) };
  const view = (s: string) => (o.compact ? compactYaml(s) : s); // P2 J1: what the model sees of a page (diffs are taken on it too)
  const fence = o.compact ? 'page' : 'yaml'; // a compacted page is never read as the yaml page (the recorder falls back to the file)
  const link = LINK.exec(sec[1]);
  if (!link) { // an explicit snapshot: whole, and the new base
    const text = sec[1].replace(/^```(?:yaml)?\n?/, '').replace(/\n?```\s*$/, '');
    // P2 J1 (lean walks only: never a learned task): a whole-page snapshot of the page the model just saw (often batched
    // right after the action that showed it) goes in as "unchanged" or as a diff; a targeted (partial) snapshot has another
    // root and stays whole, and so does the page after an interactive view (the model asked for what it did not see)
    const root = (s: string) => /\[ref=([A-Za-z0-9]+)\]/.exec(s.split('\n', 1)[0])?.[1];
    let body: string | undefined;
    if (o.compact && o.last && !o.last.partial && url && o.last.url === url && root(o.last.text) && root(o.last.text) === root(text)) {
      const d = snapshotDiff(view(o.last.text), view(text), { fullBelow: LEAN_DIFF_BELOW });
      body = d.mode === 'same' ? '(the page did not change since your last view of it above)\n'
        : d.mode === 'diff' ? `Changes since your last view of this page ("+" new, "-" gone; unchanged lines left out):\n\`\`\`diff\n${d.text}\n\`\`\`\n` : undefined;
    }
    if (!body && o.compact) body = `\`\`\`page\n${compactYaml(text)}\n\`\`\`\n`; // P2 J1
    if (body) {
      let done = false;
      const out = mapTexts(output, (s) => { if (done || !s.includes(sec[1])) return s; done = true; return s.replace(sec[1], () => o.redact(body!)); });
      if (done) return { output: out, last: { ...(url ? { url } : {}), text } };
    }
    return { output, last: { ...(url ? { url } : {}), text } };
  }
  const snap = o.read(link[1]);
  if (snap === undefined) return { output, ...(o.last ? { last: o.last } : {}) };
  const same = !!o.last && !!url && o.last.url === url;
  const page = view(snap);
  const d = same ? snapshotDiff(view(o.last!.text), page, { fullBelow: LEAN_DIFF_BELOW }) : { mode: 'full' as const, text: page }; // P2 J1: small pages diff too
  // P2 J1: a large whole page goes in as its interactive view (fenced as "page": never read as the whole yaml page)
  const big = d.mode === 'full' && page.length > LEAN_PAGE_MAX ? interactiveYaml(snap, LEAN_PAGE_MAX * 2 / 3) : undefined;
  // A diff is fenced as "diff" (never yaml) and keeps the file link after it: the learn recorder and the trajectory
  // read a yaml fence as the whole page and otherwise fall back to the file (reviewer, H3 must-fix 1).
  const body = d.mode === 'same' ? `(the page did not change since your last view)\n${link[0]}`
    : d.mode === 'diff' ? `Changes since your last view of this page ("+" new, "-" gone; unchanged lines left out):\n\`\`\`diff\n${d.text}\n\`\`\`\n${link[0]}`
    : big ? `Interactive view of the page (buttons, links, fields, headings, prices, errors; ${big.kept} of ${big.total} lines; browser_snapshot gives the whole page):\n\`\`\`page\n${big.text}\n\`\`\`\n${link[0]}` // P2 J1
    : o.compact ? `\`\`\`page\n${page}\n\`\`\`\n${link[0]}` // P2 J1
    : `\`\`\`${fence}\n${snap}\n\`\`\``;
  let done = false;
  const out = mapTexts(output, (s) => {
    if (done) return s;
    const m = LINK.exec(s);
    if (!m || m[1] !== link[1]) return s;
    done = true;
    // P2 J1: in a lean walk the echo of the Playwright code the model's own call ran is left out (the model knows what it
    // asked for); a per-flow lean task keeps it (the learn recorder reads the locator from it)
    const next = s.slice(0, m.index) + o.redact(body) + s.slice(m.index + m[0].length);
    return !o.compact ? next : next.replace(/(^|\n)### Ran Playwright code\n```[a-z]*\n[\s\S]*?\n```\n?/, '$1');
  });
  return { output: done ? out : output, last: { ...(url ? { url } : {}), text: snap, ...(big ? { partial: true } : {}) } };
}
