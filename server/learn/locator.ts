// P2 B2: Playwright locator code <-> contracts/flow.ts Locator, and Playwright MCP snapshot parsing.
// Only the locator chain of a "Ran Playwright code" line is kept; call arguments (fill values) are never parsed out.
import type { FrameRef, Locator } from '../../contracts/flow.js';

/** A locator as Playwright MCP printed it. kind 'role' maps straight onto Locator; the others need the snapshot ref map. */
export interface ParsedLocator {
  /** Frame selectors from the top page down, e.g. 'iframe[title="Secure card payment (DemoPay)"]'. */
  frameSelectors: string[];
  kind: 'role' | 'label' | 'text' | 'placeholder' | 'testid' | 'css' | 'alttext' | 'title';
  role?: string;
  /** Role name, label text, text, placeholder, test id or CSS selector, depending on kind. */
  value: string;
  exact?: boolean;
  nth?: number;
  /** The action method: click, fill, selectOption, press, check, ... */
  action?: string;
  /** P2 M3: the element was found inside another one (`A.getByRole(..)`, `A.filter({ hasText })`, `role=A >> role=B`). */
  within?: Scope;
  /** P2 M3: `.filter({ hasText: '..' })` on the element itself (a plain-text filter). */
  hasText?: string;
}
/** P2 M3: the one element a chained locator looks inside (a role, with a name and/or a text it contains). */
export type Scope = { role: string; name?: string; text?: string; exact?: boolean; nth?: number };

/** P2 M3: a regex literal from a locator argument (`{ name: /remove/i }`). */
type Re = { re: string; flags: string };
const isRe = (v: unknown): v is Re => !!v && typeof v === 'object' && typeof (v as Re).re === 'string' && typeof (v as Re).flags === 'string';

/**
 * P2 M3: a regex that is plain text (letters, spaces, escaped punctuation, optional ^...$) as a name; anything else
 * (classes, quantifiers, alternation) is not representable. ^...$ without the i flag is an exact match.
 */
export function regexName(r: Re): { name: string; exact: boolean } | null {
  let s = r.re;
  const start = s.startsWith('^');
  const end = /(^|[^\\])\$$/.test(s);
  if (start) s = s.slice(1);
  if (end) s = s.slice(0, -1);
  if (!/^(?:[^\\^$.*+?()[\]{}|]|\\[^A-Za-z0-9]|\\s)*$/.test(s)) return null;
  const name = s.replace(/\\s/g, ' ').replace(/\\(.)/g, '$1').trim();
  if (!name) return null;
  return { name, exact: start && end && !r.flags.includes('i') };
}

type Call = { name: string; args: unknown[] };

/** Parse a JS string literal at s[i] (', " or `). Returns [value, nextIndex] or null. */
function readString(s: string, i: number): [string, number] | null {
  const q = s[i];
  if (q !== "'" && q !== '"' && q !== '`') return null;
  let out = '';
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j];
    if (c === '\\') {
      const n = s[j + 1];
      out += n === 'n' ? '\n' : n === 't' ? '\t' : n;
      j++;
      continue;
    }
    if (c === q) return [out, j + 1];
    out += c;
  }
  return null;
}

/** Tiny argument parser: strings, numbers, booleans, regex-free object literals { key: value, ... }. */
function readValue(s: string, i: number): [unknown, number] | null {
  while (s[i] === ' ') i++;
  const str = readString(s, i);
  if (str) return str;
  if (s[i] === '{') {
    const obj: Record<string, unknown> = {};
    i++;
    for (;;) {
      while (s[i] === ' ' || s[i] === ',') i++;
      if (s[i] === '}') return [obj, i + 1];
      const km = /^[A-Za-z_$][\w$]*/.exec(s.slice(i));
      let key: string;
      if (km) { key = km[0]; i += key.length; } else {
        const ks = readString(s, i);
        if (!ks) return null;
        [key, i] = ks;
      }
      while (s[i] === ' ') i++;
      if (s[i] !== ':') return null;
      const v = readValue(s, i + 1);
      if (!v) return null;
      obj[key] = v[0];
      i = v[1];
    }
  }
  const m = /^(-?\d+(?:\.\d+)?|true|false|undefined|null)/.exec(s.slice(i));
  if (m) {
    const t = m[1];
    return [t === 'true' ? true : t === 'false' ? false : t === 'undefined' || t === 'null' ? undefined : Number(t), i + t.length];
  }
  // P2 M3: a regex literal (/../flags) is read as { re, flags }; regexName decides whether it is usable
  if (s[i] === '/') {
    let inClass = false;
    for (let j = i + 1; j < s.length; j++) {
      const c = s[j];
      if (c === '\\') { j++; continue; }
      if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) {
        const fl = /^[dgimsuvy]*/.exec(s.slice(j + 1))![0];
        return [{ re: s.slice(i + 1, j), flags: fl } satisfies Re, j + 1 + fl.length];
      }
    }
    return null;
  }
  // anything else: not representable
  return null;
}

function readCalls(chain: string): Call[] | null {
  const calls: Call[] = [];
  let i = 0;
  while (i < chain.length) {
    if (chain[i] === '.') i++;
    const m = /^[A-Za-z_$][\w$]*/.exec(chain.slice(i));
    if (!m) return null;
    const name = m[0];
    i += name.length;
    if (chain[i] !== '(') { calls.push({ name, args: [] }); continue; } // property access (e.g. .keyboard)
    i++;
    const args: unknown[] = [];
    for (;;) {
      while (chain[i] === ' ' || chain[i] === ',') i++;
      if (chain[i] === ')') { i++; break; }
      const v = readValue(chain, i);
      if (!v) return null;
      args.push(v[0]);
      i = v[1];
    }
    calls.push({ name, args });
  }
  return calls;
}

const LOCATOR_KINDS: Record<string, ParsedLocator['kind']> = {
  getByRole: 'role', getByLabel: 'label', getByText: 'text', getByPlaceholder: 'placeholder',
  getByTestId: 'testid', getByAltText: 'alttext', getByTitle: 'title', locator: 'css',
};

/**
 * Parse the first `await page....;` statement of a "Ran Playwright code" block into a ParsedLocator.
 * Returns null for page-level calls (goto, keyboard.press) or anything not understood.
 */
export function parseLocatorCode(code: string | undefined): ParsedLocator | null {
  if (!code) return null;
  const line = code.split(/\r?\n/).map((l) => l.trim()).find((l) => /^await page\./.test(l));
  if (!line) return null;
  const calls = readCalls(line.replace(/^await page\./, '').replace(/;\s*$/, ''));
  if (!calls?.length) return null;
  const frames: string[] = [];
  let loc: ParsedLocator | null = null;
  // P2 M3: a second locator call inside the first one: the first becomes the scope (one level, a role scope only)
  const nest = (inner: ParsedLocator): ParsedLocator | null => {
    if (!loc) return inner;
    if (loc.within || inner.within || loc.kind !== 'role' || !loc.role || loc.action) return null;
    const scope: Scope = { role: loc.role, ...(loc.value ? { name: loc.value } : {}), ...(loc.hasText ? { text: loc.hasText } : {}),
      ...(loc.exact ? { exact: true } : {}), ...(typeof loc.nth === 'number' ? { nth: loc.nth } : {}) };
    return { ...inner, within: scope };
  };
  for (let k = 0; k < calls.length; k++) {
    const c = calls[k];
    const next = calls[k + 1];
    if (c.name === 'frameLocator' && typeof c.args[0] === 'string') { if (loc) return null; frames.push(c.args[0]); continue; }
    if (c.name === 'locator' && typeof c.args[0] === 'string' && next?.name === 'contentFrame') { if (loc) return null; frames.push(c.args[0]); k++; continue; }
    // P2 I3: Playwright MCP also writes role selectors as locator('role=button[name="Apply"]') (the live bugbash runs: 51
    // of their actions); that is the same role + name (a substring match unless the name ends with "s").
    // P2 M3: also `role=A >> role=B`, regex names, `text=..`, `:has-text(..)`, `>> nth=N`.
    if (c.name === 'locator' && typeof c.args[0] === 'string') {
      const sel = selectorLocator(c.args[0]);
      if (sel === null) return null;
      if (sel) {
        const n = nest({ ...sel, frameSelectors: frames.slice() });
        if (!n) return null;
        loc = n;
        continue;
      }
    }
    const kind = LOCATOR_KINDS[c.name];
    if (kind) {
      const first = c.args[0];
      const opts = (c.args[1] && typeof c.args[1] === 'object' && !isRe(c.args[1]) ? c.args[1] : {}) as Record<string, unknown>;
      let one: ParsedLocator;
      if (kind === 'role') {
        if (typeof first !== 'string') return null;
        const nm = opts.name === undefined ? { value: '' } : nameArg(opts.name);
        if (!nm) return null;
        one = { frameSelectors: frames.slice(), kind, role: first, value: nm.value, ...(nm.exact ? { exact: true } : {}) };
      } else {
        const nm = nameArg(first);
        if (!nm) return null;
        one = { frameSelectors: frames.slice(), kind, value: nm.value, ...(nm.exact ? { exact: true } : {}) };
      }
      if (opts.exact === true) one.exact = true;
      const n = nest(one);
      if (!n) return null; // deeper chains, or a scope that is not a role, are not representable
      loc = n;
      continue;
    }
    if (!loc) return null;
    if (c.name === 'first') { loc.nth = 0; continue; }
    if (c.name === 'nth' && typeof c.args[0] === 'number') { loc.nth = c.args[0]; continue; }
    if (c.name === 'filter') { // P2 M3: only a plain-text hasText filter
      const o = c.args[0] as Record<string, unknown> | undefined;
      const keys = o && typeof o === 'object' && !isRe(o) ? Object.keys(o) : [];
      const t = keys.length === 1 && keys[0] === 'hasText' ? nameArg(o!.hasText) : null;
      if (!t || loc.hasText || typeof loc.nth === 'number') return null;
      loc.hasText = t.value;
      continue;
    }
    if (c.name === 'last' || c.name === 'and' || c.name === 'or') return null;
    loc.action = c.name; // click, fill, selectOption, press, check, setChecked, ...
    break;
  }
  return loc;
}

/** P2 M3: a name argument (string or plain-text regex) -> text, or null. */
function nameArg(v: unknown): { value: string; exact?: boolean } | null {
  if (typeof v === 'string') return { value: v };
  if (isRe(v)) { const r = regexName(v); return r ? { value: r.name, ...(r.exact ? { exact: true } : {}) } : null; }
  return null;
}

const unq = (s: string) => s.replace(/\\(.)/g, '$1');
/** P2 M3: one part of a selector string as a locator; undefined = not one of ours (CSS), null = ours but unusable. */
function selectorPart(p: string): Omit<ParsedLocator, 'frameSelectors'> | null | undefined {
  const r = /^(?:internal:)?role=([a-z]+)(?:\[name=(?:"((?:[^"\\]|\\.)*)"([si])?|\/((?:[^/\\]|\\.)*)\/([a-z]*))\])?$/.exec(p);
  if (r) {
    if (r[2] !== undefined) return { kind: 'role', role: r[1], value: unq(r[2]), ...(r[3] === 's' ? { exact: true } : {}) };
    if (r[4] !== undefined) { const n = regexName({ re: r[4], flags: r[5] ?? '' }); return n ? { kind: 'role', role: r[1], value: n.name, ...(n.exact ? { exact: true } : {}) } : null; }
    return { kind: 'role', role: r[1], value: '' };
  }
  const t = /^(?:internal:)?text=(?:"((?:[^"\\]|\\.)*)"([si])?|([^"'].*))$/.exec(p);
  if (t) return t[1] !== undefined ? { kind: 'text', value: unq(t[1]), ...(t[2] !== 'i' ? { exact: true } : {}) } : { kind: 'text', value: t[3].trim() };
  const h = /^(button|a|input\[type=["']?(?:submit|button)["']?\])?:has-text\((?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\)$/.exec(p);
  if (h) {
    const text = unq(h[2] ?? h[3] ?? '');
    return h[1] ? { kind: 'role', role: h[1] === 'a' ? 'link' : 'button', value: text } : { kind: 'text', value: text };
  }
  return undefined;
}

/** P2 M3: `locator('<selector>')`: role / text selectors, at most `scope >> element` (plus `>> nth=N`). */
function selectorLocator(sel: string): Omit<ParsedLocator, 'frameSelectors'> | null | undefined {
  const parts = sel.split(/\s+>>\s+/);
  let nth: number | undefined;
  const last = /^nth=(\d{1,3})$/.exec(parts[parts.length - 1] ?? '');
  if (last && parts.length > 1) { nth = Number(last[1]); parts.pop(); }
  if (parts.length > 2) return parts.every((x) => selectorPart(x) === undefined) ? undefined : null;
  const ps = parts.map(selectorPart);
  if (ps.some((x) => x === null)) return null;
  if (ps.some((x) => x === undefined)) return ps.every((x) => x === undefined) && nth === undefined ? undefined : null;
  const [a, b] = ps as Omit<ParsedLocator, 'frameSelectors'>[];
  let out = a;
  if (b) {
    if (a.kind !== 'role' || !a.role) return null;
    out = { ...b, within: { role: a.role, ...(a.value ? { name: a.value } : {}), ...(a.exact ? { exact: true } : {}) } };
  }
  return typeof nth === 'number' ? { ...out, nth } : out;
}

/** iframe selector -> FrameRef fields we can know without the live page (title, name). */
export function frameHints(selector: string): { title?: string; name?: string } {
  const t = /\[title=(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\]/.exec(selector);
  const n = /\[name=(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\]/.exec(selector);
  const out: { title?: string; name?: string } = {};
  if (t) out.title = (t[1] ?? t[2]).replace(/\\(.)/g, '$1');
  if (n) out.name = (n[1] ?? n[2]).replace(/\\(.)/g, '$1');
  return out;
}

// ---------- snapshots ----------

/** P2 M3: `url` = a link's own target (the snapshot's `/url:` line), in memory only: it resolves an `a[href=..]` click. */
export type Pair = { role: string; name: string; url?: string; /** P2 M3: the landmark it sits in (banner, navigation, main, contentinfo, complementary) */ land?: string };
export type RefEntry = Pair & { ref: string };

const LINE = /^\s*-\s+([a-z][a-z-]*)(?:\s+"((?:[^"\\]|\\.)*)")?((?:\s+\[[^\]]*\])*)/i;

/** Parse Playwright MCP snapshot YAML: every element line with a ref, and its role/name (name may be ''). */
export function parseSnapshot(yaml: string): RefEntry[] {
  const out: RefEntry[] = [];
  const stack: { indent: number; role: string }[] = []; // P2 M3: the landmark an element sits in (header, nav, main, footer)
  for (let raw of yaml.split(/\r?\n/)) {
    const role0 = /^(\s*)-\s+'?([a-z][a-z-]*)/i.exec(raw);
    if (role0 && !/^\s*-\s+\//.test(raw)) {
      const indent = role0[1].length;
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
      stack.push({ indent, role: role0[2].toLowerCase() });
    }
    // YAML may single-quote a whole key that contains ": " (- 'button "Pay: 238 kr" [ref=e6]')
    const quoted = /^(\s*-\s+)'((?:[^']|'')*)'(.*)$/.exec(raw);
    if (quoted) raw = `${quoted[1]}${quoted[2].replace(/''/g, "'")}${quoted[3]}`;
    // P2 M3: a link's target (`- /url: "#/p/trail-mug"` under the link line)
    const href = /^\s*-\s+\/url:\s*(?:"((?:[^"\\]|\\.)*)"|(\S+))\s*$/.exec(raw);
    if (href) { const last = out[out.length - 1]; if (last?.role === 'link' && last.url === undefined) { try { last.url = href[1] !== undefined ? JSON.parse(`"${href[1]}"`) : href[2]; } catch { last.url = href[1] ?? href[2]; } } continue; }
    const m = LINE.exec(raw);
    if (!m) continue;
    const ref = /\[ref=([a-z0-9]+)\]/i.exec(m[3] ?? '');
    if (!ref) continue;
    let name = '';
    if (m[2] !== undefined) { try { name = JSON.parse(`"${m[2]}"`); } catch { name = m[2]; } }
    const land = [...stack].slice(0, -1).reverse().find((s) => LANDMARK.has(s.role))?.role; // P2 M3
    out.push({ role: m[1].toLowerCase(), name, ref: ref[1], ...(land ? { land } : {}) });
  }
  return out;
}
const LANDMARK = new Set(['banner', 'navigation', 'main', 'contentinfo', 'complementary']);

/** The YAML of an inline snapshot section, or the [Snapshot](file) link path, from a tool result text. */
export function snapshotOf(text: string): { yaml?: string; file?: string } {
  const sec = /(?:^|\n)### Snapshot\n([\s\S]*?)(?=\n### |\s*$)/.exec(text);
  if (!sec) return {};
  const body = sec[1];
  const yaml = /```yaml\n([\s\S]*?)(?:\n```|$)/.exec(body);
  if (yaml) return { yaml: yaml[1] };
  const link = /\[Snapshot\]\(([^)]+)\)/.exec(body);
  return link ? { file: link[1] } : {};
}

/** The statement lines of the "Ran Playwright code" section (comments dropped). */
export function codeOf(text: string): string | undefined {
  const sec = /(?:^|\n)### Ran Playwright code\n```[a-z]*\n([\s\S]*?)\n```/.exec(text);
  if (!sec) return undefined;
  const lines = sec[1].split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('//'));
  return lines.length ? lines.join('\n') : undefined;
}

/** First "- Page URL:" header line of a tool result. */
export function pageUrlOf(text: string): string | undefined {
  const m = /(?:^|\n)[ \t]*-[ \t]*Page URL:[ \t]*(https?:\/\/\S+)/i.exec(text);
  return m?.[1];
}

// ---------- rendering ----------

const js = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, '\\n')}'`;

/** Frame selector for a FrameRef (title, else name, else origin prefix of src). */
export function frameSelector(f: FrameRef): string {
  const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  if (f.title) return `iframe[title=${q(f.title)}]`;
  if (f.name) return `iframe[name=${q(f.name)}]`;
  return `iframe[src^=${q(f.origin)}]`;
}

/** Playwright code for a Locator (frames after the top one become frameLocator calls). `nameExpr` overrides the name. */
export function locatorCode(l: Locator, nameExpr?: string): string {
  let s = 'page';
  for (const f of l.frames.slice(1)) s += `.frameLocator(${js(frameSelector(f))})`;
  const w = (l as { within?: Scope }).within; // P2 M3: the scope of a chained locator
  if (w) {
    s += `.getByRole(${js(w.role)}${w.name ? `, { name: ${js(w.name)}${w.exact ? ', exact: true' : ''} }` : ''})`;
    if (w.text) s += `.filter({ hasText: ${js(w.text)} })`;
    if (typeof w.nth === 'number') s += `.nth(${w.nth})`;
  }
  const opts = [`name: ${nameExpr ?? js(l.name)}`];
  if (l.exact) opts.push('exact: true');
  s += !l.name && !nameExpr?.replace(/^'|'$/g, '') ? `.getByRole(${js(l.role)})` : `.getByRole(${js(l.role)}, { ${opts.join(', ')} })`; // P2 M3: a nameless element inside a scope
  if (typeof l.nth === 'number') s += `.nth(${l.nth})`;
  return s;
}
