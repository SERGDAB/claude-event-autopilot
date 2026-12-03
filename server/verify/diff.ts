// P2 E1: `autopilot verify` step 1. Reads the git diff of the user's project and turns it into signals (routes, labels,
// words) that map changed code to the flows that exercise it. Git runs with literal arguments (execFileSync, no shell).
// Pure parts (parseDiff, classify, routesOfPath, signalsOf) are unit-tested in server/verify.test.ts.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export class VerifyStartError extends Error {}

export type FileKind = 'ui' | 'code' | 'other';
export type ChangedFile = {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  added: string[];
  removed: string[];
  /** Unchanged lines around the hunks and the hunk headers' function context. */
  context: string[];
};
/** A signal and where it came from. strong: from a changed line or the file's own path; weak: from context. */
export type Sig = { value: string; strong: boolean; file: string };
export type FileSignals = { path: string; kind: FileKind; status: ChangedFile['status']; routes: Sig[]; labels: Sig[]; words: Sig[] };
export type Signals = { files: FileSignals[] };

const git = (cwd: string, args: string[], maxBuffer = 64 * 1024 * 1024) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

/** The diff of the working tree (committed + staged + unstaged) against the merge base with `base`, plus untracked files. */
export function readDiff(cwd: string, base: string): { base: string; mergeBase: string; text: string; untracked: string[]; top: string } {
  try { git(cwd, ['rev-parse', '--is-inside-work-tree']); } catch {
    throw new VerifyStartError(`${cwd} is not a git repository. Run autopilot verify inside your app's repo (or pass --cwd).`);
  }
  if (!/^[\w./@^~+=#-]{1,200}$/.test(base) || base.startsWith('-')) throw new VerifyStartError(`not a git ref: ${base}`);
  let mergeBase = '';
  let used = base;
  for (const ref of [base, `origin/${base}`]) {
    try { mergeBase = git(cwd, ['merge-base', 'HEAD', ref]).trim(); used = ref; break; } catch { /* next */ }
  }
  if (!mergeBase) {
    // a repo with no commits yet, or a base that does not exist here
    throw new VerifyStartError(`cannot find the base "${base}" (tried ${base} and origin/${base}). In CI, check out with fetch-depth: 0; locally pass --base <branch or commit>.`);
  }
  // the user's git config must not change the format we parse (prefixes, quoted paths, text conversion)
  const fixed = ['-c', 'core.quotePath=false', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'color.ui=false'];
  const top = git(cwd, ['rev-parse', '--show-toplevel']).trim();
  const text = git(top, [...fixed, 'diff', '-U3', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '-M', mergeBase, '--']);
  // untracked files of the whole repo, root-relative like the diff's paths
  const untracked = git(top, [...fixed, 'ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  return { base: used, mergeBase, text, untracked, top };
}

/** Unified diff -> changed files. Binary files appear with no lines. */
export function parseDiff(text: string): ChangedFile[] {
  const out: ChangedFile[] = [];
  let cur: ChangedFile | null = null;
  let inHunk = false; // header lines (---, +++, index) only come before a file's first @@
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      const m = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/.exec(line);
      cur = { path: m ? m[2] : line.slice(11), status: 'modified', added: [], removed: [], context: [] };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    if (!inHunk && line.startsWith('new file mode')) { cur.status = 'added'; continue; }
    if (!inHunk && line.startsWith('deleted file mode')) { cur.status = 'deleted'; continue; }
    if (!inHunk && line.startsWith('rename to ')) { cur.status = 'renamed'; cur.path = line.slice(10); continue; }
    if (!inHunk && (line.startsWith('+++ ') || line.startsWith('--- ') || line.startsWith('Binary files ')) || line.startsWith('index ') || line.startsWith('similarity ') || line.startsWith('rename from ') || line.startsWith('old mode') || line.startsWith('new mode')) continue;
    if (line.startsWith('@@')) { inHunk = true; const h = /^@@[^@]*@@\s?(.*)$/.exec(line)?.[1]; if (h) cur.context.push(h); continue; }
    if (line.startsWith('+')) cur.added.push(line.slice(1));
    else if (line.startsWith('-')) cur.removed.push(line.slice(1));
    else if (line.startsWith(' ')) cur.context.push(line.slice(1));
  }
  return out;
}

/** Untracked files as "added" with their text (small text files only). */
export function untrackedFiles(cwd: string, names: string[]): ChangedFile[] {
  // all of them count as changed; only the first 200 are read for signals
  return names.slice(0, 2000).map((n, i) => i >= 200 ? { path: n.replace(/\\/g, '/'), status: 'added' as const, added: [], removed: [], context: [] } : untrackedOne(cwd, n));
}
function untrackedOne(cwd: string, n: string): ChangedFile {
  return [n].map((n) => {
    let added: string[] = [];
    try {
      const f = path.join(cwd, n);
      const st = fs.lstatSync(f); // never follow a symlink out of the repo
      if (st.isFile() && st.size < 512 * 1024) { const t = fs.readFileSync(f, 'utf8'); if (!t.includes('\0')) added = t.split(/\r?\n/); }
    } catch { /* gone or unreadable */ }
    return { path: n.replace(/\\/g, '/'), status: 'added' as const, added, removed: [], context: [] };
  })[0];
}

const UI_EXT = /\.(tsx|jsx|vue|svelte|astro|html?|css|scss|sass|less|styl|mdx|hbs|handlebars|ejs|pug|erb|twig|liquid|cshtml|razor)$/i;
const CODE_EXT = /\.(ts|js|mjs|cjs|mts|cts|py|rb|go|rs|java|kt|php|cs|ex|exs|swift|dart|scala|sql|graphql|gql|prisma)$/i;
/** Docs, images and lockfiles by extension or name; tests by name or by a top-level test folder; repo tooling folders. */
const DOC_FILE = /\.(md|markdown|txt|rst|adoc|png|jpe?g|gif|ico|webp|avif|bmp|lock|lockb)$|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|LICENSE|LICENCE|CODEOWNERS)$/i;
const TEST_FILE = /\.(test|spec|stories)\.[cm]?[jt]sx?$|(^|\/)__tests__\/|^(tests?|e2e|cypress|playwright)\//i;
const TOOLING = /^(\.github|\.vscode|\.idea|\.devcontainer|docs?)\//i;

/** ui: a page, component or style; code: anything else that can change app behaviour (the default for unknown files);
 * other: docs, tests, images, lockfiles, editor and CI config. */
export function classify(p: string): FileKind {
  const f = p.replace(/\\/g, '/');
  if (TEST_FILE.test(f) || TOOLING.test(f) || DOC_FILE.test(f)) return 'other';
  if (UI_EXT.test(f) || /\.svg$/i.test(f)) return 'ui';
  if (/(^|\/)(components?|pages|views|routes|screens|layouts?|app|templates|ui)\//i.test(f) && CODE_EXT.test(f)) return 'ui';
  return 'code';
}

const segClean = (s: string) => s.replace(/\[\.\.\.(\w+)\]/g, ':$1').replace(/\[(\w+)\]/g, ':$1').replace(/^\$(\w+)$/, ':$1');
const isGroup = (s: string) => /^\(.*\)$/.test(s) || s.startsWith('@') || s.startsWith('_');

/** Routes a file serves, from framework conventions (Next app/pages, SvelteKit, Remix, Nuxt/Vue, plain HTML, generic dirs). */
export function routesOfPath(p: string): string[] {
  const f = p.replace(/\\/g, '/');
  const join = (segs: string[]) => '/' + segs.filter((s) => s && !isGroup(s) && s !== 'index').map(segClean).join('/');
  let m: RegExpExecArray | null;
  // Next.js app router: app/(group)/checkout/[id]/page.tsx
  if ((m = /(?:^|\/)app\/(.*?)\/?(page|layout|loading|error|template)\.[cm]?[jt]sx?$/.exec(f))) return [join(m[1].split('/'))];
  // SvelteKit: src/routes/checkout/+page.svelte
  if ((m = /(?:^|\/)routes\/(.*?)\/?\+(page|layout)(\.server)?\.(svelte|[jt]s)$/.exec(f))) return [join(m[1].split('/'))];
  // Remix flat routes: app/routes/checkout.$id.tsx
  if ((m = /(?:^|\/)app\/routes\/([^/]+?)(\/route)?\.[cm]?[jt]sx?$/.exec(f))) return [join(m[1].replace(/^_index$/, '').split('.'))];
  // Next pages router, Nuxt: pages/checkout/index.tsx, pages/cart.vue (not _app, _document, api)
  if ((m = /(?:^|\/)pages\/(.+)\.(?:[cm]?[jt]sx?|vue|astro|svelte|mdx)$/.exec(f))) {
    if (/^(api\/|_)/.test(m[1])) return [];
    return [join(m[1].split('/'))];
  }
  // generic: views/Checkout.vue, screens/CartScreen.tsx, routes/checkout.tsx
  if ((m = /(?:^|\/)(?:views|screens|routes)\/(.+)\.(?:[cm]?[jt]sx?|vue|svelte|html?)$/.exec(f))) {
    return [join(m[1].split('/').map((s) => kebab(s.replace(/(View|Screen|Page|Route)$/, ''))))];
  }
  // plain HTML pages: public/checkout.html (index.html is the root, too generic to count)
  if ((m = /([^/]+)\.html?$/.exec(f)) && m[1].toLowerCase() !== 'index') return ['/' + kebab(m[1])];
  return [];
}

const kebab = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[_\s]+/g, '-').toLowerCase();

export const STOP_WORDS = new Set(('src app lib libs page pages index component components layout layouts view views screen screens route routes ' +
  'util utils helper helpers hook hooks style styles css scss test tests spec main default export import from const return function class ' +
  'props state type types interface true false null undefined async await this that with then else button input form label value text ' +
  'div span section header footer html body head script module public static assets client server shared common core base item items ' +
  'data list new edit get set use the and for you your not are has have was will can all any http https www localhost json').split(' '));

/** Lower-case words (≥ 4 letters, not stop words) from an identifier or path. */
export function wordsOf(s: string): string[] {
  return [...new Set(s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9æøåäöü]+/i)
    .filter((w) => w.length >= 4 && !/^\d+$/.test(w) && !STOP_WORDS.has(w)))];
}

const ROUTE_LIT = /["'`](#?\/[a-z0-9][a-z0-9\-_/:#.[\]$]*)["'`]/gi;
const STR_LIT = /(["'`])((?:(?!\1)[^\\\n]|\\.){3,60})\1/g;
const TEXT_NODE = />\s*([^<>{}\n]{3,60}?)\s*</g;
const ARIA = /aria-label\s*=\s*\{?\s*["'`]([^"'`]{3,60})["'`]/gi;
const COMPONENT = /<([A-Z][A-Za-z0-9]{2,40})[\s/>]|\b(?:function|const|class)\s+([A-Z][A-Za-z0-9]{2,40})\b/g;

/** A label worth matching: has letters, is not code, an URL, a CSS class list or an import path. */
function labelOk(s: string): boolean {
  const t = s.trim();
  if (t.length < 3 || t.length > 60 || !/[A-Za-zÆØÅæøå]{2}/.test(t)) return false;
  if (/^[./@#~]|[{}();=<>$\\]|https?:|^[a-z0-9-]+(\s+[a-z0-9-]+:?[a-z0-9-]*)*$/.test(t) && !/\s[A-Z]|^[A-Z][a-z]/.test(t)) return false;
  if (/^[a-z]+([A-Z][a-z]+)+$/.test(t)) return false; // camelCase identifier
  return true;
}

export function routesInLine(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(ROUTE_LIT)) {
    const r = m[1].replace(/\/+$/, '');
    if (r && r !== '#' && !/\.(js|css|png|svg|json|ico|jpe?g|webp)$/i.test(r) && !/^\/\//.test(r)) out.push(r.toLowerCase());
  }
  return out;
}

export function labelsInLine(line: string): string[] {
  const out = new Set<string>();
  for (const m of line.matchAll(STR_LIT)) if (labelOk(m[2])) out.add(m[2].trim());
  for (const m of line.matchAll(TEXT_NODE)) if (labelOk(m[1])) out.add(m[1].trim());
  for (const m of line.matchAll(ARIA)) out.add(m[1].trim());
  return [...out];
}

/** Signals per changed file. */
export function signalsOf(files: ChangedFile[]): Signals {
  return {
    files: files.map((f) => {
      const routes: Sig[] = [];
      const labels: Sig[] = [];
      const words: Sig[] = [];
      const add = (arr: Sig[], value: string, strong: boolean) => {
        const ex = arr.find((x) => x.value === value);
        if (ex) ex.strong ||= strong; else if (arr.length < 60) arr.push({ value, strong, file: f.path });
      };
      for (const r of routesOfPath(f.path)) add(routes, r, true);
      for (const w of wordsOf(f.path.replace(/\.[^./]+$/, ''))) add(words, w, true);
      const changed = [...f.added, ...f.removed];
      const kind = classify(f.path);
      for (const l of changed) {
        for (const r of routesInLine(l)) add(routes, r, true);
        if (kind === 'ui') for (const s of labelsInLine(l)) add(labels, s, true); // config/code strings may hold keys: never sent to the model
        for (const m of l.matchAll(COMPONENT)) for (const w of wordsOf(m[1] ?? m[2])) add(words, w, true);
      }
      for (const l of f.context) for (const r of routesInLine(l)) add(routes, r, false);
      return { path: f.path, kind, status: f.status, routes, labels, words };
    }),
  };
}
