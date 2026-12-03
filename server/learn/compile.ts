// P2 B2: the compiler. A successful task's recorded actions -> a contracts/flow.ts Flow (status 'candidate'), or a
// rejection with a reason code. Rules: every fill/select value is a placeholder; locators are
// role + name only; names and URLs carry no personal data; query strings are stripped unless allow-listed;
// postconditions use URL patterns or role + name that appeared after the step; final pay steps are marked and the
// flow stops before payment unless the task had an approved purchase.
import type { Flow, FlowParam, FlowStep, FrameRef, Locator, Postcondition } from '../../contracts/flow.js';
import { isPlaceholder } from '../../contracts/flow.js';
import { domainOf } from '../config.js';
import { isFinalPayClick, siteMatches } from '../purchase.js';
import { parseLocatorCode, type Pair, type Scope } from './locator.js'; // P2 M3: Scope
import {
  containsPersonal, goalParams, inferIntent, looksSensitive, mapLiteral, placeholdersIn, stableName,
  type MapContext, type ProfileEntry,
} from './placeholders.js';
import type { RecordedAction } from './recorder.js';
import { flowIdOf, safeSegment } from './store.js';
import { echoesFixture, fixtureFor, fixtureSink, type FixtureSink } from './fixtures.js'; // P2 I3
import { isLocalTestHost } from './fixture-store.js'; // P2 I3: anti-masking only on local test sites

export type Rejection = { ok: false; code: string; reason: string; step?: number; kind?: string };
type Ok<T> = { ok: true } & T;

export interface CompileInput {
  taskId: string;
  goal: string;
  intent?: string;
  params?: Record<string, unknown>;
  actions: RecordedAction[];
  purchaseApproved: boolean;
  profile: ProfileEntry[];
  /** Masks known secrets (the server's redactor). A name or URL it changes holds a secret. */
  redact?: (s: string) => string;
  /** P2 I3: turn made-up values into suite fixtures when the start page is a local test host (daemon paths). */
  fixtures?: boolean;
}

export const ALLOWED_QUERY_KEYS = new Set(['q', 'query', 'search', 's', 'page', 'category', 'sort']);
const CHECKOUT_PAGE = /checkout|kasse|kassen|payment|betaling|\/pay\b|bestilling/i;
const CONFIRM_PAGE = /confirm|thank|takk|\/done\b|#\/done|receipt|kvittering|bekreft|order-?(complete|received|confirmation)|success/i;
const BUY_WORDS = /(?<![\p{L}])(buy|kjøp|complete|fullfør|submit)(?![\p{L}])/iu;
const ADD_TO_CART = /(?<![\p{L}])(add to (cart|basket|bag)|legg i (handle)?(kurv|vogn)|buy now|kjøp nå)(?![\p{L}])/iu;
const KEY_NAME = /^(Enter|Tab|Escape|Backspace|Delete|Space|Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown|F\d{1,2})$|^(Control|Shift|Alt|Meta|ControlOrMeta)(\+[A-Za-z0-9]+)+$/;

const reject = (code: string, reason: string, step?: number, kind?: string): Rejection => ({ ok: false, code, reason, ...(step !== undefined ? { step } : {}), ...(kind ? { kind } : {}) });

/** Control characters and braces out, whitespace collapsed, at most 80 chars. */
export function sanitizeName(s: string): string {
  // control/format characters and line/paragraph separators (U+2028/2029 end a JS line comment) and braces out
  return s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}{}`]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** origin + path + hash, no query: what URL postconditions match. */
export function canonicalUrl(u: string | undefined): string | undefined {
  if (!u) return undefined;
  try { const x = new URL(u); return `${x.origin}${x.pathname}${x.hash}`; } catch { return undefined; }
}
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const originOf = (u: string | undefined) => { try { return u ? new URL(u).origin : undefined; } catch { return undefined; } };

interface Ctx extends MapContext {
  redact: (s: string) => string;
  item?: string;
  /** P2 I3: made-up values on a local test host become {{fixture:name}} (daemon learning paths only). */
  fixtures?: FixtureSink;
  /** P2 I3: elements seen so far in the run, per page (set by buildSteps): a check must not be one of them. */
  seen?: SeenPages;
}

/** P2 I3: every role+name a run has seen, per page (origin+path+hash), and elements seen on 2+ pages (site chrome). */
export class SeenPages {
  private byPage = new Map<string, Pair[]>();
  private pagesOf = new Map<string, Set<string>>();
  add(url: string | undefined, pairs: Pair[] | undefined) {
    const u = canonicalUrl(url);
    if (!u || !pairs?.length) return;
    const list = this.byPage.get(u) ?? [];
    list.push(...pairs);
    this.byPage.set(u, list.slice(-2000));
    for (const p of pairs) { const k = `${p.role}|${p.name}`; const s = this.pagesOf.get(k) ?? new Set(); s.add(u); this.pagesOf.set(k, s); }
  }
  on(url: string | undefined): Pair[] {
    const u = canonicalUrl(url);
    const chrome = [...this.pagesOf.entries()].filter(([, s]) => s.size >= 2).map(([k]) => { const i = k.indexOf('|'); return { role: k.slice(0, i), name: k.slice(i + 1) }; });
    return [...(u ? this.byPage.get(u) ?? [] : []), ...chrome];
  }
}

/** Clean a URL for a goto step: allow-listed query keys whose value is a task param stay (templated), the rest goes. */
export function cleanUrl(raw: string, ctx: Ctx): Ok<{ url: string }> | Rejection {
  let u: URL;
  try { u = new URL(raw); } catch { return reject('bad_url', 'a navigation URL could not be parsed'); }
  if (!/^https?:$/.test(u.protocol)) return reject('bad_url', 'only http(s) navigations can be replayed');
  if (u.username || u.password) return reject('url_credentials', 'a URL carries credentials');
  const bad = urlProblem(u, ctx);
  if (bad) return bad;
  const kept: string[] = [];
  for (const [k, v] of u.searchParams) {
    if (!ALLOWED_QUERY_KEYS.has(k.toLowerCase())) continue;
    const ph = Object.entries(ctx.params).find(([, p]) => p.toLowerCase() === v.toLowerCase());
    if (ph) kept.push(`${encodeURIComponent(k)}={{task.${ph[0]}}}`);
    else if (/^[\w-]{1,20}$/.test(v) && !looksSensitive(v) && !containsPersonal(v, ctx)) kept.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  }
  const url = `${u.origin}${u.pathname}${kept.length ? `?${kept.join('&')}` : ''}${u.hash}`;
  if (ctx.redact(url) !== url) return reject('secret_in_url', 'a URL contains a secret');
  return { ok: true, url };
}

const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** Path or fragment that holds a token, an id, personal data, a secret, or the item (product-specific URL). */
function urlProblem(u: URL, ctx: Ctx): Rejection | null {
  const segs = [...u.pathname.split('/'), ...u.hash.replace(/^#/, '').split(/[/?&=]/)].map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
  for (const d of segs) {
    if (/@/.test(d) || /[A-Za-z0-9_-]{24,}/.test(d) || looksSensitive(d) || containsPersonal(d, ctx))
      return reject('url_token', 'a URL path or fragment looks like it holds a token, an id or personal data');
    // a product page URL would replay the learning run's product for any item
    if (ctx.item && d.length > 3 && (slug(d).includes(slug(ctx.item)) || d.toLowerCase().includes(ctx.item.toLowerCase())))
      return reject('item_in_url', 'a URL names the item, so the flow would always open that product');
  }
  const canon = `${u.origin}${u.pathname}${u.hash}`;
  if (ctx.redact(canon) !== canon) return reject('secret_in_url', 'a URL contains a secret');
  return null;
}

/** URL check for a step: the page's URL (no query) as an exact pattern, or no check when the URL is not stable/safe. */
export function urlPost(u: string | undefined, ctx: Ctx): Postcondition { // P2 H2: exported
  const c = canonicalUrl(u);
  if (!c) return {};
  try { if (urlProblem(new URL(c), ctx)) return {}; } catch { return {}; }
  return { urlMatches: `^${esc(c)}$` };
}

/** Role/name for one locator line (or the snapshot ref when Playwright used getByLabel/getByText/CSS). */
/**
 * P2 I3: a field addressed by a CSS selector maps to role + name only when it is unambiguous on the page the step ran on:
 * the model's element description names exactly one form field there, or the selector is input[type=number|search] and
 * the page had exactly one spinbutton / searchbox.
 */
function uniqueField(line: string | undefined, a: RecordedAction): (Pair & { within?: Scope }) | undefined { // P2 M3: + within
  if (!a.before?.length || !/^\s*await page\.locator\(/.test(line ?? '')) return undefined;
  // P2 M3: a link addressed by its target (`a[href="#/p/trail-mug"]`, `header a[href="#/cart"]`): the links of the
  // before-snapshot with that url must all have one name (then the name is the locator)
  const css = parseLocatorCode(line)?.value ?? '';
  // (no nested quantifiers: this runs on every CSS line the operator writes)
  const sel = css.trim().slice(0, 300);
  const href = /(?:^|[\s>])a\[href=(?:"([^"]+)"|'([^']+)'|([^\]"'\s]+))\]$/.exec(sel);
  if (href) {
    const want = href[1] ?? href[2] ?? href[3];
    // `header a[...]`: only links in that landmark, and the locator is scoped to it
    const lm = /^(header|nav|main|footer|aside)\b/.exec(sel)?.[1];
    const land = lm ? ({ header: 'banner', nav: 'navigation', main: 'main', footer: 'contentinfo', aside: 'complementary' } as Record<string, string>)[lm] : undefined;
    const pool = land ? a.before.filter((p) => p.land === land) : a.before;
    const links = pool.filter((p) => p.role === 'link' && p.name && p.url === want);
    const others = pool.filter((p) => p.role === 'link' && p.name === links[0]?.name && p.url !== want); // the same name elsewhere: a replay by name could take it
    return links.length && !others.length && links.every((p) => p.name === links[0].name) ? { role: 'link', name: links[0].name, ...(land ? { within: { role: land } } : {}) } : undefined;
  }
  const FIELD = /^(textbox|spinbutton|searchbox|combobox)$/;
  const fields = a.before.filter((p) => FIELD.test(p.role) && p.name);
  const el = typeof a.modelInput.element === 'string' ? a.modelInput.element.trim().toLowerCase() : '';
  const byName = el ? fields.filter((p) => p.name.trim().toLowerCase() === el) : [];
  if (byName.length === 1) return byName[0];
  const t = /input\[type=["']?(number|search)["']?\]/.exec(line ?? '')?.[1];
  const byRole = t ? fields.filter((p) => p.role === (t === 'number' ? 'spinbutton' : 'searchbox')) : [];
  return byRole.length === 1 ? byRole[0] : undefined;
}

/**
 * P2 M3: a text / label / placeholder / title target (getByText('Remove'), text=Remove, :has-text("Remove")) is the one
 * interactive element of the step's before-snapshot with exactly that name; a role target without a name is the one
 * element of that role. Else nothing (the step stays unsupported).
 */
const INTERACTIVE = /^(button|link|textbox|spinbutton|searchbox|combobox|checkbox|radio|switch|tab|menuitem|option|slider|listbox)$/;
function uniqueByName(p: ReturnType<typeof parseLocatorCode>, a: RecordedAction): Pair | undefined {
  if (!p || !a.before?.length || p.frameSelectors.length) return undefined;
  if (p.kind === 'role') {
    const same = a.before.filter((x) => x.role === p.role && x.name);
    return !p.value && !p.within && same.length === 1 ? same[0] : undefined;
  }
  if (!['text', 'label', 'placeholder', 'title'].includes(p.kind) || !p.value.trim()) return undefined;
  const want = p.value.trim().toLowerCase();
  const hits = a.before.filter((x) => INTERACTIVE.test(x.role) && x.name.trim().toLowerCase() === want);
  return hits.length === 1 ? hits[0] : undefined;
}

/** P2 M3: a scope name without its changing tail (prices, counts): the words before the first token with a digit. */
function scopeName(raw: string): string {
  const s = sanitizeName(stableName(sanitizeName(raw)).name);
  const out: string[] = [];
  for (const w of s.split(' ')) { if (/\d/.test(w)) break; out.push(w); }
  return out.join(' ').replace(/[\s·•|:,–-]+$/, '').trim();
}

/** P2 M3: the scope of a chained locator, checked like a name (no secret, profile value, test value, number, token). */
function scopeFor(w: Scope, ctx: Ctx, i: number, kind: string): Ok<{ within: Scope }> | Rejection {
  const name = w.name ? scopeName(w.name) : undefined;
  const text = w.text ? scopeName(w.text) : undefined;
  if ((w.name && !name) || (w.text && !text)) return reject('locator_unstable', 'a chained locator scope is only a number or price', i, kind);
  for (const t of [name, text]) {
    if (!t) continue;
    if (ctx.redact(t) !== t) return reject('secret_in_locator', 'a locator name contains a secret', i, kind);
    if (containsPersonal(t, ctx)) return reject('personal_in_locator', 'a locator name contains profile data', i, kind);
    if (echoesFixture(ctx.fixtures, t)) return reject('fixture_in_locator', 'a locator name repeats a typed test value', i, kind);
    if (looksSensitive(t)) return reject('sensitive_in_locator', 'a locator name looks like an e-mail, number or token', i, kind);
  }
  const changed = (w.name && name !== sanitizeName(w.name)) || (w.text && text !== sanitizeName(w.text));
  // the task's item in a scope is templated like in a name (a replay for another item acts on that item's row)
  const it = (t: string | undefined) => (t && ctx.item && t.toLowerCase().includes(ctx.item.toLowerCase()) ? t.replace(new RegExp(esc(ctx.item), 'i'), '{{task.item}}') : t);
  if (ctx.item) return { ok: true, within: { role: w.role, ...(name ? { name: it(name)! } : {}), ...(text ? { text: it(text)! } : {}), ...(typeof w.nth === 'number' ? { nth: w.nth } : {}) } };
  return { ok: true, within: { role: w.role, ...(name ? { name } : {}), ...(text ? { text } : {}), ...(w.exact && !changed ? { exact: true } : {}), ...(typeof w.nth === 'number' ? { nth: w.nth } : {}) } };
}

function locatorFor(line: string | undefined, ref: Pair | undefined, a: RecordedAction, frames: FrameRef[] | undefined, ctx: Ctx, i: number):
  Ok<{ target: Locator }> | Rejection {
  const parsed = parseLocatorCode(line);
  let role: string | undefined;
  let name: string | undefined;
  let exact = false;
  let nth: number | undefined;
  let within: Scope | undefined; // P2 M3
  // P2 M3: a name AND a text filter on the element itself cannot be kept as role + name (dropping either could match another element)
  if (parsed?.value && parsed.hasText) return reject('locator_unsupported', 'a locator filters a named element by text', i, a.short);
  if (parsed?.within) { // P2 M3: a chained locator: the scope, and the element inside it
    const w = scopeFor(parsed.within, ctx, i, a.short);
    if (!w.ok) return w;
    within = w.within;
    if (parsed.kind === 'role') { role = parsed.role; name = parsed.value || (ref && ref.role === parsed.role ? ref.name : ''); exact = !!parsed.exact && !!parsed.value; nth = parsed.nth; }
    else if (ref) { role = ref.role; name = ref.name; nth = parsed.nth; }
    if (parsed.hasText && role && !name) name = parsed.hasText;
  } else if (parsed?.kind === 'role' && (parsed.value || parsed.hasText)) { role = parsed.role; name = parsed.value || parsed.hasText; exact = !!parsed.exact && !!parsed.value; nth = parsed.nth; }
  else if (ref) {
    role = ref.role; name = ref.name; nth = parsed?.nth;
  } else if (!parsed?.frameSelectors.length) { // P2 I3: a CSS selector (locator('input[type=number]')): the one field it can be
    const u = parsed && parsed.kind !== 'css' ? uniqueByName(parsed, a) : uniqueField(line, a); // P2 M3: text/label/role-only targets
    if (u) { role = u.role; name = u.name; nth = parsed?.nth; const uw = (u as { within?: Scope }).within; if (uw) within = uw; }
  }
  if (!role || (!name && !within)) return reject('locator_unsupported', 'a step has no role + accessible name locator', i, a.short);
  name ??= '';
  // P2 M3: the same role + name twice on the page (a header link and a link in the page): the one in the ref's landmark
  if (!within && ref && ref.role === role && ref.name === name && ref.land && !parsed?.frameSelectors.length) {
    const same = (a.before ?? []).filter((p) => p.role === role && p.name === name);
    if (same.length > 1 && same.filter((p) => p.land === ref.land).length === 1) { within = { role: ref.land }; nth = undefined; }
  }
  const top = originOf(a.urlBefore ?? a.urlAfter);
  if (!top) return reject('page_unknown', 'the page a step ran on is unknown', i, a.short);
  const chain: FrameRef[] = [{ origin: top }];
  if (parsed?.frameSelectors.length) {
    if (!frames || frames.length !== parsed.frameSelectors.length || frames.some((f) => !f.origin))
      return reject('frame_origin_unknown', 'an iframe step has no recorded frame origin', i, a.short);
    chain.push(...frames);
  }
  name = sanitizeName(name);
  // secrets are checked on the name as the page had it (before prices/counts are stripped)
  if (ctx.redact(name) !== name) return reject('secret_in_locator', 'a locator name contains a secret', i, a.short);
  let templated = false;
  let templatedCaseOk = true; // P2 E1
  if (ctx.item && name.toLowerCase().includes(ctx.item.toLowerCase())) {
    const at = name.toLowerCase().indexOf(ctx.item.toLowerCase());
    templatedCaseOk = name.slice(at, at + ctx.item.length) === ctx.item;
    name = `${name.slice(0, at)}{{task.item}}${name.slice(at + ctx.item.length)}`;
    templated = true;
  } else if (ctx.item && ADD_TO_CART.test(name) && !/\{\{task\.item\}\}/.test(`${within?.name ?? ''} ${within?.text ?? ''}`)) { // P2 M3: a scope that names the item names it
    // "Add to cart" that doesn't name the item: which product it adds depends on the page or position, not the task
    return reject('item_not_in_locator', 'an add-to-cart click does not name the item', i, a.short);
  }
  const s = stableName(name);
  if ((!s.name && !(within && !name)) || s.name === '{{task.item}}' && !templated) return reject('locator_unstable', 'a locator name is only a number or price', i, a.short); // P2 M3: a nameless element inside a scope
  const counted = s.changed && /\(?\d{1,3}\)?\s*$/.test(name); // P2 I3: the page showed a count after the name ("Cart (2)")
  if (s.changed) { name = s.name; exact = false; }
  const bare = name.replace(/\{\{task\.item\}\}/g, '');
  if (containsPersonal(bare, ctx)) return reject('personal_in_locator', 'a locator name contains profile data', i, a.short);
  if (echoesFixture(ctx.fixtures, bare)) return reject('fixture_in_locator', 'a locator name repeats a typed test value', i, a.short); // P2 I3
  if (looksSensitive(bare)) return reject('sensitive_in_locator', 'a locator name looks like an e-mail, number or token', i, a.short);
  if (ctx.redact(bare) !== bare) return reject('secret_in_locator', 'a locator name contains a secret', i, a.short);
  const target: Locator = { frames: chain, role, name, ...(counted ? { counted: true } : {}), ...(within ? { within } : {}) } as Locator; // P2 I3: counted; P2 M3: within
  // never nth for item names: a re-sorted list must not click another product. P2 E1: exact only when the page spelled
  // the item exactly as the task did; Playwright's exact match is case-sensitive, so "booster pack" in the goal would
  // never match "Booster Pack" on the page again (found by autopilot verify on the demo shop).
  if (templated) { if (!s.changed && templatedCaseOk) target.exact = true; }
  else {
    if (exact) target.exact = true;
    if (typeof nth === 'number') target.nth = nth;
  }
  return { ok: true, target };
}

function valueFor(raw: unknown, ctx: Ctx, i: number, kind: string, label?: string, field?: { role: string; frames: number; url?: string }): Ok<{ value: string }> | Rejection {
  if (typeof raw !== 'string' && typeof raw !== 'number') return reject('bad_value', 'a step value is missing', i, kind);
  const s = String(raw);
  if (isPlaceholder(s)) return { ok: true, value: s.replace(/\s+/g, '') };
  if (/\{\{|\}\}/.test(s)) return reject('mixed_placeholder', 'a value mixes a placeholder with literal text', i, kind);
  const ph = mapLiteral(s, ctx, label);
  if (ph) return { ok: true, value: ph };
  // P2 I3: on a local test host, a made-up test value becomes a suite fixture (the value goes to the fixture file)
  if (ctx.fixtures && field) {
    const f = fixtureFor(ctx.fixtures, s, { label: label ?? '', role: field.role, frames: field.frames, ...(field.url ? { url: field.url } : {}) }, ctx);
    if (f.ok) return { ok: true, value: f.placeholder };
    return reject(f.code, 'a typed value is not a profile, vault, inbox or task value, and may not be a test fixture', i, kind);
  }
  return reject('unmapped_value', 'a typed value is not a profile, vault, inbox or task value', i, kind);
}

/** P2 I3: did the learning run see this action change the page (URL, or the role+name pairs before vs after)? */
function changedPage(a: RecordedAction): boolean {
  const b = canonicalUrl(a.urlBefore);
  const c = canonicalUrl(a.urlAfter);
  if (b && c && b !== c) return true;
  if (!a.before || !a.after) return false; // unknown: never enforced
  const key = (p: Pair) => `${p.role}|${p.name}`;
  const had = new Set(a.before.map(key));
  const has = new Set(a.after.map(key));
  return had.size !== has.size || [...has].some((k) => !had.has(k));
}
const NAV_KEY = /^(Tab|Shift\+Tab|Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/;

/** A postcondition from the role+name pairs that appeared after the step (none containing digits or personal data). */
export function appearedPost(before: Pair[] | undefined, after: Pair[] | undefined, ctx: Ctx, seenOnPage: Pair[] = []): Postcondition {
  if (!after?.length || !before) return {};
  // P2 I3: "already there" = any element of that role, before the step or seen earlier on this page (or on several
  // pages: header/footer chrome), whose name contains the candidate's name once counts and prices are stripped. Replay
  // matches names as substrings, so such a check would hold without the step doing anything.
  const norm = (s: string) => stableName(sanitizeName(s)).name.replace(/\d+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  const had = [...before, ...seenOnPage].map((p) => ({ role: p.role, name: norm(p.name) }));
  const already = (p: Pair) => { const n = norm(p.name); return !!n && had.some((h) => h.role === p.role && h.name.includes(n)); };
  const ORDER = ['heading', 'dialog', 'button', 'link', 'textbox', 'combobox', 'checkbox', 'radio', 'tab'];
  const cands = after
    .filter((p) => !already(p) && ORDER.includes(p.role))
    .map((p) => ({ role: p.role, name: sanitizeName(p.name) }))
    .filter((p) => p.name.length >= 2 && p.name.length <= 60 && !/\d/.test(p.name) && !looksSensitive(p.name)
      && !containsPersonal(p.name, ctx) && ctx.redact(p.name) === p.name && !echoesFixture(ctx.fixtures, p.name)) // P2 I3: no test value echoed in a check
    .map((p) => (ctx.item && p.name.toLowerCase().includes(ctx.item.toLowerCase())
      ? { role: p.role, name: p.name.replace(new RegExp(esc(ctx.item), 'i'), '{{task.item}}') } : p));
  cands.sort((x, y) => ORDER.indexOf(x.role) - ORDER.indexOf(y.role));
  return cands[0] ? { visible: cands[0] } : {};
}

function postFor(a: RecordedAction, ctx: Ctx, kind: FlowStep['kind']): Postcondition {
  const b = canonicalUrl(a.urlBefore);
  const c = canonicalUrl(a.urlAfter);
  if (c && b !== c) return urlPost(a.urlAfter, ctx);
  if (kind === 'fill') return {}; // never a check derived from the typed value
  return appearedPost(a.before, a.after, ctx, ctx.seen?.on(a.urlBefore) ?? []); // P2 I3: no check that was already on the page
}

function finalPayOf(a: RecordedAction, name: string): boolean {
  const el = typeof a.modelInput.element === 'string' ? a.modelInput.element : '';
  if (isFinalPayClick('browser_click', { element: el, name })) return true;
  const onCheckout = CHECKOUT_PAGE.test(canonicalUrl(a.urlBefore) ?? '');
  const toConfirm = !!a.urlAfter && canonicalUrl(a.urlAfter) !== canonicalUrl(a.urlBefore) && CONFIRM_PAGE.test(canonicalUrl(a.urlAfter) ?? '');
  return onCheckout && (toConfirm || BUY_WORDS.test(name) || BUY_WORDS.test(el));
}

function labelOf(s: FlowStep): string {
  const q = (t: string) => `“${t}”`;
  // P2 M3: a chained locator names its scope; a nameless element is named by its role
  const tgt = (t: Locator) => { const w = (t as { within?: Scope }).within; return `${t.role}${t.name ? ` ${q(t.name)}` : ''}${w ? ` in ${w.role}${w.name ? ` ${q(w.name)}` : ''}${w.text ? ` with ${q(w.text)}` : ''}` : ''}`; };
  switch (s.kind) {
    case 'goto': { try { const u = new URL(s.url); return `Open ${u.host}${u.pathname}${u.hash}`; } catch { return 'Open the page'; } }
    case 'click': return `Click ${tgt(s.target)}${s.finalPay ? ' (final pay)' : ''}`;
    case 'fill': return `Fill ${tgt(s.target)} with ${s.value}`;
    case 'select': return `Select ${s.value} in ${q(s.target.name)}`;
    case 'press': return `Press ${s.key}${s.target ? ` in ${q(s.target.name)}` : ''}${(s as { finalPay?: boolean }).finalPay ? ' (final pay)' : ''}`;
    case 'llm': return s.instruction;
  }
}

type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type Draft = DistOmit<FlowStep, 'id' | 'label'> & { finalPay?: boolean; /** P2 I3: the learning run saw this step change the page (replay: a no-op is a mismatch) */ expectChange?: boolean };

const lines0 = (a: RecordedAction) => (a.locatorCode ?? '').split('\n')[0];
const ref0 = (a: RecordedAction) => (typeof a.modelInput.target === 'string' ? a.refs?.[a.modelInput.target] : undefined);

/** Recorded actions -> steps (no ids/labels yet). Shared by the compiler and flow_repair. */
export function buildSteps(actions: RecordedAction[], ctx: Ctx, opts: { truncate?: boolean } = {}): Ok<{ steps: Draft[]; stopped?: Rejection & { step: number } }> | Rejection {
  const steps: Draft[] = [];
  ctx.seen ??= new SeenPages(); // P2 I3: kept on the context, so later segments of one run see the earlier pages too
  for (let i = 0; i < actions.length; i++) {
    ctx.seen.add(actions[i].urlBefore, actions[i].before); // P2 I3
    const r = stepsOf(actions[i], i, steps, ctx);
    ctx.seen.add(actions[i].urlAfter ?? actions[i].urlBefore, actions[i].after); // P2 I3: only after its own check was chosen
    if (r === 'stop') break;
    // P2 H2: truncate = keep what compiled before the first action that cannot be expressed (fields of a form fill
    // before the bad one included), instead of rejecting the whole run
    if (r) return opts.truncate ? { ok: true, steps, stopped: { ...r, step: r.step ?? i } } : r;
  }
  return { ok: true, steps };
}

/** One recorded action -> its steps (pushed onto `steps`); 'stop' ends the flow (hand-over to a payment site). */
function stepsOf(a: RecordedAction, i: number, steps: Draft[], ctx: Ctx): Rejection | 'stop' | null {
  const offDomain = (u: string | undefined) => { const d = domainOf(u); return !!d && !siteMatches(ctx.domain, d); };
  {
    const inp = a.modelInput;
    // a checkout click that hands over to a hosted payment page / 3-D Secure on another site ends the flow there
    if (!offDomain(a.urlBefore) && offDomain(a.urlAfter) && a.short === 'click' && CHECKOUT_PAGE.test(canonicalUrl(a.urlBefore) ?? '')) {
      const l = locatorFor(lines0(a), ref0(a), a, a.frames, ctx, i);
      if (!l.ok) return l;
      steps.push({ kind: 'click', target: l.target, post: {}, finalPay: true });
      return 'stop';
    }
    if (offDomain(a.urlBefore) || offDomain(a.urlAfter)) return reject('off_domain', 'a step ran on or led to another site', i, a.short);
    const lines = (a.locatorCode ?? '').split('\n');
    const ref = (r: unknown) => (typeof r === 'string' ? a.refs?.[r] : undefined);
    switch (a.short) {
      case 'navigate': case 'navigate_back': {
        const raw = a.short === 'navigate' && typeof inp.url === 'string' ? inp.url : a.urlAfter;
        if (!raw) return reject('bad_url', 'a navigation has no URL', i, a.short);
        const c = cleanUrl(raw, ctx);
        if (!c.ok) return { ...c, step: i, kind: a.short };
        if (offDomain(c.url)) return reject('off_domain', 'a navigation leaves the site', i, a.short);
        const prev = steps[steps.length - 1];
        if (prev?.kind === 'goto' && prev.url === c.url) return null;
        steps.push({ kind: 'goto', url: c.url, post: urlPost(a.urlAfter ?? raw, ctx) });
        break;
      }
      case 'click': {
        const l = locatorFor(lines[0], ref(inp.target), a, a.frames, ctx, i);
        // P2 M3: a click on something with no role + name (page text) that the learning run saw change nothing (same URL,
        // same role+name pairs before and after) made no state a replay needs: it is left out instead of ending the flow
        const pk = !l.ok ? parseLocatorCode(lines[0])?.kind : undefined;
        if (!l.ok && l.code === 'locator_unsupported' && a.before && a.after && !changedPage(a)
          && (pk === 'text' || (pk === 'css' && !/input|select|textarea|option|label|\[type=|checkbox|radio/i.test(lines[0] ?? '')))) return null;
        if (!l.ok) return l;
        const step: Draft = { kind: 'click', target: l.target, post: postFor(a, ctx, 'click'), ...(changedPage(a) && isLocalTestHost(ctx.domain) && l.target.frames.length === 1 ? { expectChange: true } : {}) }; // P2 I3: expectChange
        if (finalPayOf(a, l.target.name)) step.finalPay = true;
        steps.push(step);
        break;
      }
      case 'type': {
        const l = locatorFor(lines[0], ref(inp.target), a, a.frames, ctx, i);
        if (!l.ok) return l;
        const v = valueFor(inp.text, ctx, i, a.short, l.target.name || (l.target.role === 'spinbutton' ? 'number' : ''), { role: l.target.role, frames: l.target.frames.length, ...(a.urlBefore ? { url: a.urlBefore } : {}) }); // P2 I3: field info; P2 M3: a nameless number field in a scope
        if (!v.ok) return v;
        if (inp.slowly === true) return reject('unsupported', 'typing slowly is not replayable', i, a.short);
        steps.push({ kind: 'fill', target: l.target, value: v.value, post: {} });
        if (inp.submit === true) {
          const press: Draft = { kind: 'press', key: 'Enter', target: l.target, post: postFor(a, ctx, 'press'), ...(changedPage(a) && isLocalTestHost(ctx.domain) && l.target.frames.length === 1 ? { expectChange: true } : {}) }; // P2 I3
          if (finalPayOf(a, '')) press.finalPay = true;
          steps.push(press);
        }
        break;
      }
      case 'select_option': {
        const vals = Array.isArray(inp.values) ? inp.values : [];
        if (vals.length !== 1) return reject('unsupported', 'multi-select is not replayable', i, a.short);
        const l = locatorFor(lines[0], ref(inp.target), a, a.frames, ctx, i);
        if (!l.ok) return l;
        const v = valueFor(vals[0], ctx, i, a.short, l.target.name, { role: l.target.role, frames: l.target.frames.length, ...(a.urlBefore ? { url: a.urlBefore } : {}) }); // P2 I3: field info
        if (!v.ok) return v;
        steps.push({ kind: 'select', target: l.target, value: v.value, post: postFor(a, ctx, 'select') });
        break;
      }
      case 'fill_form': {
        const fields = Array.isArray(inp.fields) ? (inp.fields as Record<string, unknown>[]) : [];
        if (!fields.length || lines.length < fields.length) return reject('unsupported', 'a form fill could not be matched to its locators', i, a.short);
        for (let k = 0; k < fields.length; k++) {
          const f = fields[k];
          if (parseLocatorCode(lines[k])?.frameSelectors.length && k > 0) return reject('frame_origin_unknown', 'a form fill inside an iframe', i, a.short);
          const l = locatorFor(lines[k], ref(f.target), a, k === 0 ? a.frames : undefined, ctx, i);
          if (!l.ok) return l;
          if (f.type === 'checkbox' || f.type === 'radio') {
            if (f.value !== 'true') return reject('unsupported', 'unchecking in a form fill is not replayable', i, a.short);
            steps.push({ kind: 'click', target: l.target, post: {} });
          } else {
            const v = valueFor(f.value, ctx, i, a.short, l.target.name, { role: l.target.role, frames: l.target.frames.length, ...(a.urlBefore ? { url: a.urlBefore } : {}) }); // P2 I3: field info
            if (!v.ok) return v;
            steps.push(f.type === 'combobox' ? { kind: 'select', target: l.target, value: v.value, post: {} } : { kind: 'fill', target: l.target, value: v.value, post: {} });
          }
        }
        break;
      }
      case 'press_key': {
        const key = typeof inp.key === 'string' ? inp.key : '';
        if (!KEY_NAME.test(key)) return reject('typed_keys', 'single key presses (typed text) are not replayable', i, a.short);
        const step: Draft = { kind: 'press', key, post: postFor(a, ctx, 'press'), ...(changedPage(a) && isLocalTestHost(ctx.domain) && !NAV_KEY.test(key) ? { expectChange: true } : {}) }; // P2 I3: expectChange
        if (key === 'Enter' && finalPayOf(a, '')) step.finalPay = true;
        steps.push(step);
        break;
      }
      default:
        return reject('unsupported', `browser_${a.short} is not replayable as data`, i, a.short);
    }
  }
  return null;
}

/** Number steps s1..sN and label them. */
export function finishSteps(drafts: Draft[]): FlowStep[] {
  return drafts.map((d, i) => {
    const s = { ...d, id: `s${i + 1}`, label: '' } as FlowStep;
    s.label = labelOf(s);
    return s;
  });
}

export function paramsOf(steps: FlowStep[]): FlowParam[] {
  const names = new Set<string>();
  for (const s of steps) {
    const texts = [s.kind === 'goto' ? s.url : '', 'value' in s ? s.value : '', 'target' in s && s.target ? s.target.name : '',
      s.post.visible?.name ?? '', s.post.urlMatches ?? '',
      ...('target' in s && s.target ? [(s.target as { within?: Scope }).within?.name ?? '', (s.target as { within?: Scope }).within?.text ?? ''] : [])]; // P2 M3: a scope's item
    for (const t of texts) for (const p of placeholdersIn(t)) if (p.startsWith('task.')) names.add(p.slice(5));
  }
  return [...names].map((name) => ({ name, kind: name === 'qty' ? 'number' : 'string', required: true }));
}

/** Short AWM-style prose: what the flow does, its steps with placeholders, params, quirks. */
export function noteOf(f: Omit<Flow, 'version' | 'note'> & { version?: number }): string {
  const lines = [
    `Flow ${f.id}${f.version ? ` v${f.version}` : ''} (${f.status}): ${f.intent} on ${f.domain}, ${f.steps.length} steps.`,
    ...f.steps.map((s, i) => `${i + 1}. ${s.label}${s.post.urlMatches ? ' -> URL check' : s.post.visible ? ` -> sees ${s.post.visible.role} “${s.post.visible.name}”` : ''}`),
    f.params.length ? `Params: ${f.params.map((p) => p.name).join(', ')}.` : 'No params.',
    f.stopBefore === 'payment' ? 'Stops before the final pay step (needs an approved request_purchase).' : '',
    f.steps.some((s) => s.kind !== 'goto' && 'target' in s && s.target && s.target.frames.length > 1) ? 'Some steps are inside a payment iframe.' : '',
  ];
  return lines.filter(Boolean).join('\n');
}

export function slugOf(intent: string, params: Record<string, string>): string {
  const last = params.item?.trim().split(/\s+/).pop();
  return safeSegment(last ? `${intent}-${last}` : intent);
}

/** Compile a successful task's actions into a candidate flow, or say why not. */
export function compileFlow(inp: CompileInput): Ok<{ draft: Omit<Flow, 'version'>; /** P2 I3 */ fixtures?: FixtureSink }> | Rejection {
  const actions = inp.actions.filter((a) => a.ok);
  if (!actions.length) return reject('no_actions', 'the task made no browser actions');
  const first = actions[0];
  const startUrl = first.short === 'navigate' && typeof first.modelInput.url === 'string' ? first.modelInput.url : first.urlBefore;
  const domain = domainOf(startUrl);
  if (!domain) return reject('page_unknown', 'the start page is unknown');
  const params = goalParams(inp.goal, inp.params);
  const sink = inp.fixtures ? fixtureSink(startUrl, inp.taskId) : undefined; // P2 I3
  const ctx: Ctx = { domain, params, profile: inp.profile, redact: inp.redact ?? ((s) => s), ...(params.item ? { item: params.item } : {}), ...(sink ? { fixtures: sink } : {}) };
  const built = buildSteps(actions, ctx);
  if (!built.ok) return built;
  let drafts = built.steps;
  if (!drafts.length || drafts.every((d) => d.kind === 'goto')) return reject('no_actions', 'the task made no replayable actions');
  if (drafts[0].kind !== 'goto') {
    const c = cleanUrl(first.urlBefore ?? '', ctx);
    if (!c.ok) return c;
    drafts = [{ kind: 'goto', url: c.url, post: urlPost(first.urlBefore, ctx) }, ...drafts];
  }
  const steps = finishSteps(drafts);
  const hasPay = steps.some((s) => (s as { finalPay?: boolean }).finalPay);
  const intent = inferIntent(inp.goal, inp.intent);
  const draft: Omit<Flow, 'version'> = {
    id: flowIdOf(domain, slugOf(intent, params)),
    domain: safeSegment(domain),
    intent,
    params: paramsOf(steps),
    steps,
    ...(hasPay && !inp.purchaseApproved ? { stopBefore: 'payment' as const } : {}),
    note: '',
    status: 'candidate',
    provenance: { taskIds: [inp.taskId] },
  };
  draft.note = noteOf(draft);
  return { ok: true, draft, ...(sink ? { fixtures: sink } : {}) }; // P2 I3
}

/** Same steps (ignoring labels' wording)? Used to skip saving an identical new version. */
export function sameSteps(a: FlowStep[], b: FlowStep[]): boolean {
  const strip = (s: FlowStep[]) => JSON.stringify(s.map(({ label: _l, ...rest }) => rest));
  return strip(a) === strip(b);
}

/** One-line description of a step for diffs: "s3 click link “Go to checkout”". */
export const stepLine = (s: FlowStep) => `${s.id} ${s.label}`;

/** Diff of a repair: removed and added step lines. */
export function repairDiff(removed: FlowStep[], added: FlowStep[]): string {
  return [...removed.map((s) => `- ${stepLine(s)}`), ...added.map((s) => `+ ${stepLine(s)}`)].join('\n');
}

export type { Ctx as CompileContext, Draft as StepDraft };
