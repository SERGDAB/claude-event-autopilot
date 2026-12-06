// P2 M1: page truth for the gates. Before a browser call that acts (click, drag, check, select, type
// with submit, Enter/Space, a fill_form checkbox) the gate resolves its target the way @playwright/mcp 0.0.86 does (a
// snapshot ref through `aria-ref=`, or a selector / locator expression through Playwright's own parser) on the real
// Page objects (the MCP runs in-process on Autopilot's BrowserContext), reads the element's own name, role, frame and
// form from the page, and classifies on that. The model's `element` text is kept for the ask text and logs only.
//
// Three outcomes:
//   resolved   - the gate judges a VIEW of the input whose labels are the page's own (see viewOf)
//   unresolved - Autopilot's browser has (or should have) a page but the target cannot be found or read (stale ref, no
//                match, an unknown target form, coordinates, covered or hidden, an error or timeout): acting calls are
//                refused (fail closed)
//   blind      - no browser page can exist (Claude in Chrome mode; Autopilot's browser never started, so a click lands on
//                a blank page): the old label rules apply (documented residual for Chrome mode)
import type { Page, Frame, Locator as PwLocator, ElementHandle } from 'playwright-core';
import { BROWSER } from './config.js';
import { isFinalPayClick, markJudgedFinal, markJudgedPage, moneyIn } from './purchase.js'; // P2 T2: markJudgedPage, moneyIn
import { isReversibleClick } from './autonomy.js';
import { isProcessorHostName } from './card-frames.js'; // P2 T2

type Input = Record<string, unknown>;

/** What the page says about one element the call would act on (read in the page, never from the model). */
export interface ElementFacts {
  role: string;
  /** The element's own accessible name (aria-labelledby, aria-label, value of input buttons, img/svg alt/title, text). */
  name: string;
  /** Its visible text when it differs from the name (display, capped). */
  text: string;
  /** All of its visible text (capped at 2000) for the pay-word check of buttons. */
  full: string;
  /** A submit control (button in a form without type, type=submit, input submit/image). */
  submit: boolean;
  /** The form's default button (the first submit control: the one Enter in a field presses). */
  defaultSubmit: boolean;
  /** A disclosure or selection (aria-expanded, -controls, -selected, -checked; not -pressed: a toggle button can submit). */
  stateful: boolean;
  /** A choice: radio, checkbox, option, tab, switch, or inside the label of a radio/checkbox. Choosing is not paying. */
  choice: boolean;
  /** The form holds card fields (cc-* autocomplete, card/cvc/expiry names, a card iframe). */
  cardForm: boolean;
  /** Names of the form's default submit control (for Enter in a field). */
  formDefault: string[];
  formAction?: string;
  /** iframe srcs inside the form (the payment-host check runs in Node). */
  formFrames: string[];
  inTop: boolean;
  frameUrl: string;
}

export type Verdict = {
  /** final pay / place order on the page's own evidence */
  finalPay: boolean;
  /** a submit control or a control on a checkout/payment page with no readable name */
  unnamed: boolean;
  /** every acted-on element is in the top frame */
  inTop: boolean;
  /** the page's own names (for the view and the ask text) */
  names: string[];
  /** checkout-like page or form */
  checkout: boolean;
  /** P2 M5: every fact of every judged element (identity for the re-check right before the click) */
  print: string;
  /** P2 T2: the top URL of the tab the judged element is in */
  top?: string;
  /** P2 T2: a final pay on a processor checkout page: the money amounts that page shows ("NOK 10,00 | NOK 10,00"),
   * '' when it shows none, absent when it could not be read */
  pageAmounts?: string;
};

export type Truth =
  | { state: 'none' }
  | { state: 'blind' }
  | { state: 'unresolved'; why: string }
  | ({ state: 'resolved' } & Verdict);

// ---------------------------------------------------------------- pages

type PageSource = (taskId?: string) => Promise<Page | 'none' | 'lost' | null>;
let testPages: PageSource | null = null;
/** tests: where the page comes from (null = evidence.pageForTruth). A test source returning null means 'none'. */
export function _setTruthPages(f: PageSource | null) { testPages = f; }
async function taskPage(taskId?: string): Promise<Page | 'none' | 'lost'> {
  try {
    if (testPages) return (await testPages(taskId)) ?? 'none';
    return await (await import('./evidence.js')).pageForTruth(taskId);
  } catch { return 'lost'; }
}
let paymentHost: ((u: string) => boolean) | null = null;
async function isPaymentFrameUrl(u: string): Promise<boolean> {
  if (!paymentHost) {
    try { paymentHost = (await import('./browser-host.js')).isPaymentFrameUrl; } catch { return true; } // fail closed
  }
  return paymentHost(u);
}

const within = <T>(p: Promise<T>, ms: number, fallback: T): Promise<T> => {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p.catch(() => fallback), new Promise<T>((r) => { t = setTimeout(() => r(fallback), ms); t.unref?.(); })])
    .finally(() => { if (t) clearTimeout(t); });
};

// ---------------------------------------------------------------- what a call acts on

const REF = /^(f\d+)?e\d+$/;
const ENTERISH = /^(enter|return|numpadenter|space|spacebar| )$/i;
const short = (tool: string) => tool.replace(/^mcp__.+?__/, '').toLowerCase();

type Act =
  | { kind: 'target'; target: string; as: 'click' | 'select' }
  | { kind: 'submit'; target: string } // type with submit: the field's form
  | { kind: 'focus'; spaceOnly?: boolean } // Enter / Space on whatever has focus (spaceOnly: typed spaces, harmless in a field)
  | { kind: 'typed'; target: string; submit: boolean; spaces: boolean } // P2 M5 (WAVE-M B2): typing into a target; not a text field = a click
  | { kind: 'refuse'; why: string };

// P2 M5 (WAVE-M B2): keys that do nothing to a focused button. Anything else (Enter, Return, Space, "\n", "\r",
// KP_Enter, Accept, Execute, unknown names) acts on the focused element.
const HARMLESS_KEY = /^(tab|arrow(up|down|left|right)|up|down|left|right|escape|esc|backspace|delete|del|home|end|pageup|pagedown|page_up|page_down|shift|control|ctrl|alt|option|meta|cmd|command|super|win|capslock|insert|f\d{1,2}|[^\s])$/i;
/** Does pressing this key (or key sequence "Tab Return", combo "Control+Enter") act on the focused element? Raw, untrimmed. */
export function keyActs(raw: string): boolean {
  if (/[\r\n]/.test(raw)) return true;
  const s = raw.trim();
  if (!s) return raw.length > 0; // spaces only = Space
  for (const tok of s.split(/\s+/)) {
    const last = tok.split('+').pop() ?? '';
    if (!last || !HARMLESS_KEY.test(last)) return true;
  }
  return false;
}

/** The model's raw target for a call: `target` (what the MCP uses), else `ref`; both and different -> refuse. */
function targetOf(input: Input, key = 'target', alt = 'ref'): string | null | undefined {
  const t = typeof input[key] === 'string' ? (input[key] as string) : undefined;
  const r = typeof input[alt] === 'string' ? (input[alt] as string) : undefined;
  if (t !== undefined && r !== undefined && t !== r) return null;
  return t ?? r;
}

const keyOf = (input: Input) => String(input.key ?? '').trim().split('+').pop() ?? '';

/** The acting parts of one (non-batch) call. Empty = nothing to judge (reads, typing without submit, navigation). */
export function actsOf(tool: string, input: Input): Act[] {
  const t = short(tool);
  const action = typeof input.action === 'string' ? input.action.toLowerCase() : '';
  const out: Act[] = [];
  const tgt = (key = 'target', alt = 'ref') => targetOf(input, key, alt);
  const need = (as: 'click' | 'select', v: string | null | undefined, what: string) => {
    if (v === null) out.push({ kind: 'refuse', why: `the call names two different elements (${what})` });
    else if (!v) out.push({ kind: 'refuse', why: `no element was named (${what})` });
    else out.push({ kind: 'target', target: v, as });
  };
  // Claude in Chrome's computer tool (blind mode in practice): clicks by ref or coordinate
  if (t === 'computer' || t.endsWith('computer')) {
    if (/click/.test(action)) {
      const r = tgt('ref', 'target');
      if (r) out.push({ kind: 'target', target: r, as: 'click' }); else out.push({ kind: 'refuse', why: 'a click by coordinates cannot be checked' });
    } else if (action === 'key' && keyActs(String(input.text ?? ''))) out.push({ kind: 'focus' }); // P2 M5: every key of the sequence
    else if (action === 'type' && /[\r\n]/.test(String(input.text ?? ''))) out.push({ kind: 'focus' }); // P2 M5: a typed newline is Enter
    else if (action === 'type' && / /.test(String(input.text ?? ''))) out.push({ kind: 'focus', spaceOnly: true }); // P2 M5: a space on a focused button
    else if (action === 'left_click_drag') out.push({ kind: 'refuse', why: 'a drag by coordinates cannot be checked' });
    return out;
  }
  if (/mouse_(click|down|up|drag)|click_xy|drag_xy/.test(t)) return [{ kind: 'refuse', why: 'a click by coordinates cannot be checked' }];
  if (/click|(^|_)check$|uncheck/.test(t)) { need('click', tgt(), 'click'); return out; }
  if (/drag/.test(t)) { need('click', tgt('startTarget', 'startRef'), 'drag start'); need('click', tgt('endTarget', 'endRef'), 'drag end'); return out; }
  if (/select_option/.test(t)) { need('select', tgt(), 'select'); return out; }
  if (/fill_form/.test(t)) {
    for (const f of Array.isArray(input.fields) ? (input.fields as Input[]) : []) {
      const ty = String(f?.type ?? '').toLowerCase();
      if (ty === 'checkbox' || ty === 'radio') need('click', targetOf(f ?? {}), `form field ${String(f?.name ?? '')}`.trim());
      else if (ty === 'combobox') need('select', targetOf(f ?? {}), `form field ${String(f?.name ?? '')}`.trim());
    }
    return out;
  }
  // P2 M5 (WAVE-M B2): every typing call with a target is judged: typed into something that is not a text field (a
  // button), the keys press it (`slowly` with a space or a newline places the order). press_sequentially types into focus.
  if (/press_sequentially|browser_type|^type$|(^|_)fill$/.test(t)) {
    const text = String(input.text ?? input.value ?? '');
    const submit = input.submit === true || /[\r\n]/.test(text);
    const v = /press_sequentially/.test(t) ? undefined : tgt();
    if (v === null) out.push({ kind: 'refuse', why: 'the call names two different elements' });
    else if (v) out.push({ kind: 'typed', target: v, submit, spaces: /\s/.test(text) });
    else if (submit) out.push({ kind: 'focus' });
    else if (/ /.test(text)) out.push({ kind: 'focus', spaceOnly: true });
    return out;
  }
  if (/press_key|keydown|keyup|^key$/.test(t)) {
    if (keyActs(String(input.key ?? ''))) out.push({ kind: 'focus' }); // P2 M5 (WAVE-M B2): the raw key ("\n" was trimmed to nothing)
    return out;
  }
  return out;
}

const isBatch = (input: Input) => Array.isArray(input.actions);

// ---------------------------------------------------------------- in the page

// Plain JavaScript source (tsx would wrap nested functions in a __name helper the page does not have); fn() below turns
// it into a real function once.
/**
 * (e, mode) => facts for the element and for what the click really reaches: its activation element (closest button/link/
 * label...), a label's control, the element at its centre after scrolling it into view (a wrapper selector lands on the
 * button inside), and the interactive elements inside a container target. mode 'submit' = Enter in this field: the
 * form's default button. A click whose centre is covered by something unrelated, or a zero-size target, returns
 * [{ covered: true }] (Playwright would not click it either; the gate refuses).
 */
const FACTS_ONE_JS = String.raw`(el, mode) => {
  const T = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n || 80);
  const ACT = 'button, input[type=submit], input[type=image], input[type=button], input[type=reset], a[href], [role=button], [role=link], [role=menuitem], [role=radio], [role=checkbox], [role=tab], [role=option], [role=switch], summary, label, input, select, textarea, [onclick]';
  const CHOICE = '[role=radio], [role=checkbox], [role=option], [role=tab], [role=switch], [role=menuitemradio], [role=menuitemcheckbox], input[type=radio], input[type=checkbox], option';
  const roleOf = (e) => {
    const r = (e.getAttribute('role') || '').trim().split(/\s+/)[0].toLowerCase();
    if (r) return r;
    const t = e.tagName.toLowerCase();
    const ty = (e.getAttribute('type') || '').toLowerCase();
    if (t === 'button' || t === 'summary') return 'button';
    if (t === 'a' && e.hasAttribute('href')) return 'link';
    if (t === 'input') return ['submit', 'button', 'reset', 'image'].includes(ty) ? 'button' : ty === 'checkbox' ? 'checkbox' : ty === 'radio' ? 'radio' : 'textbox';
    if (t === 'select') return 'combobox';
    if (t === 'textarea') return 'textbox';
    if (t === 'option') return 'option';
    if (t === 'label') return 'label';
    return t;
  };
  const byId = (e, id) => { const r = e.getRootNode && e.getRootNode(); const x = (r && r.getElementById ? r.getElementById(id) : null) || document.getElementById(id); return x ? x.textContent : ''; };
  const nameOf = (e) => {
    const lb = e.getAttribute('aria-labelledby');
    if (lb) { const s = T(lb.split(/\s+/).map((id) => byId(e, id)).join(' ')); if (s) return s; }
    const al = T(e.getAttribute('aria-label')); if (al) return al;
    const t = e.tagName.toLowerCase();
    const ty = (e.getAttribute('type') || '').toLowerCase();
    if (t === 'input' && ['submit', 'button', 'reset'].includes(ty)) return T(e.value || (ty === 'submit' ? 'Submit' : ''));
    if (t === 'input' && ty === 'image') return T(e.getAttribute('alt'));
    if ((t === 'input' || t === 'select' || t === 'textarea') && e.labels && e.labels.length) return T([...e.labels].map((l) => l.innerText).join(' '));
    const txt = T(e.innerText != null ? e.innerText : e.textContent);
    if (txt) return txt;
    const img = e.querySelector ? e.querySelector('img[alt], svg[aria-label], svg title') : null;
    return T((img && (img.getAttribute('alt') || img.getAttribute('aria-label') || img.textContent)) || e.getAttribute('title'));
  };
  const submitOf = (e) => {
    const t = e.tagName.toLowerCase();
    const ty = (e.getAttribute('type') || '').toLowerCase();
    return (t === 'button' && (ty === '' || ty === 'submit') && !!e.form) || (t === 'input' && (ty === 'submit' || ty === 'image'));
  };
  const formOf = (e) => e.form || e.closest('form');
  const defaultOf = (f) => {
    const all = [...f.elements, ...f.querySelectorAll('input[type=image]')].filter((x) => submitOf(x));
    all.sort((a, b) => (a.compareDocumentPosition(b) & 4 ? -1 : 1));
    return all[0] || null;
  };
  const cardForm = (f) => [...f.querySelectorAll('input, iframe')].some((x) => {
    const ac = (x.getAttribute('autocomplete') || '').toLowerCase();
    const id = (x.getAttribute('name') || '') + ' ' + (x.id || '');
    return /(^|\s)cc-/.test(ac) || /(card.?num|cardnumber|ccnum|cc-?num|cvc|cvv|csc|security.?code|expir|exp.?date|kortnummer)/i.test(id)
      || (x.tagName === 'IFRAME' && /card|kort/i.test(x.getAttribute('title') || ''));
  });
  const choiceOf = (e) => {
    if (e.matches && e.matches(CHOICE)) return true;
    if (e.closest && e.closest('[role=radio], [role=checkbox], [role=option], [role=tab], [role=switch], option')) return true;
    const l = e.closest ? e.closest('label') : null;
    const c = l && l.control;
    return !!c && (c.type === 'radio' || c.type === 'checkbox') && !(e.closest('button, a[href], [role=button], [role=link]') && l.contains(e.closest('button, a[href], [role=button], [role=link]')));
  };
  const one = (e) => {
    const f = formOf(e);
    const def = f ? defaultOf(f) : null;
    const name = nameOf(e);
    const full = String(e.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
    const text = T(full, 60);
    let action;
    try { action = f ? new URL(f.getAttribute('action') || '', location.href).href : undefined; } catch (x) { action = undefined; }
    return {
      role: roleOf(e), name, text: text.toLowerCase() === name.toLowerCase() ? '' : text, full, submit: submitOf(e), defaultSubmit: !!def && def === e,
      stateful: ['aria-expanded', 'aria-controls', 'aria-selected', 'aria-checked'].some((a) => e.hasAttribute(a)),
      choice: choiceOf(e),
      cardForm: f ? cardForm(f) : false, formDefault: def ? [nameOf(def)].filter(Boolean) : [], formAction: action,
      formFrames: f ? [...f.querySelectorAll('iframe')].slice(0, 5).map((x) => x.getAttribute('src') || '') : [],
      inTop: window === window.top, frameUrl: location.href,
    };
  };
  if (mode === 'submit') {
    const f = formOf(el);
    const def = f ? defaultOf(f) : null;
    return [Object.assign(one(def || el), { viaEnter: true, noForm: !f })];
  }
  const skip = (x) => !x || x === document.body || x === document.documentElement;
  const cands = new Set([el]);
  const act = el.closest(ACT);
  if (!skip(act)) cands.add(act);
  for (const x of [el, act]) if (x && x.tagName === 'LABEL' && x.control) cands.add(x.control);
  // a container target: the controls inside it (a click on it lands on whichever is at its centre)
  if (!el.matches(ACT)) for (const d of [...el.querySelectorAll(ACT)].slice(0, 20)) cands.add(d);
  if (mode === 'click') {
    if (el.scrollIntoViewIfNeeded) el.scrollIntoViewIfNeeded(true); else el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return [{ covered: true }];
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit || !(el.contains(hit) || hit.contains(el))) return [{ covered: true }];
    cands.add(hit);
    const ha = hit.closest(ACT);
    if (!skip(ha)) { cands.add(ha); if (ha.tagName === 'LABEL' && ha.control) cands.add(ha.control); }
  }
  return [...cands].map(one);
}`;
/** () => the active element of this document (null for the body). */
const ACTIVE_JS = `() => { const a = document.activeElement; return !a || a === document.body || a === document.documentElement ? null : a; }`;
/** (e) => a frame element (focus goes on inside it)? */
const IS_FRAME_JS = `(e) => e.tagName === 'IFRAME' || e.tagName === 'FRAME'`;
/** (e) => is it a text field (Enter submits its form) rather than a button? */
const FIELD_JS = `(e) => { const t = e.tagName.toLowerCase(); const ty = (e.getAttribute('type') || '').toLowerCase(); const r = (e.getAttribute('role') || '').toLowerCase();
  if (/button|link|menuitem|checkbox|radio|switch|tab|option/.test(r)) return false;
  if (e.isContentEditable || /^(textbox|searchbox|combobox|spinbutton)$/.test(r)) return true;
  return t === 'textarea' || t === 'select' || (t === 'input' && !['submit', 'button', 'image', 'reset', 'checkbox', 'radio'].includes(ty)); }`;

/** A real function from the source (Playwright calls a function; a string is only an expression). Built once each. */
const fns = new Map<string, unknown>();
function fn<F>(src: string): F { let f = fns.get(src); if (!f) { f = new Function(`return (${src});`)(); fns.set(src, f); } return f as F; }

// ---------------------------------------------------------------- classification

const CHECKOUT_SEG = /^(checkout|check-out|kasse|kassen|betal|betaling|payment|pay|order|ordre|place-order|bestill|bestilling|confirm|purchase|handlekurv)$/i;
/** A checkout-like URL (path or hash-route segments, never the query). */
export function checkoutLikeUrl(u: string | undefined): boolean {
  if (!u) return false;
  try { const x = new URL(u); return `${x.pathname}/${x.hash.replace(/^#/, '').split('?')[0]}`.split('/').some((s) => CHECKOUT_SEG.test(s)); } catch { return false; }
}
const finalWords = (s: string) => !!s && isFinalPayClick('browser_click', { element: s });
const BUTTONISH = /^(button|menuitem|summary)$/;

type Raw = ElementFacts & { viaEnter?: boolean; noForm?: boolean; covered?: boolean };

async function classify(facts: Raw[], topUrl: string): Promise<Verdict> {
  const names: string[] = [];
  let finalPay = false, unnamed = false, inTop = true, checkout = checkoutLikeUrl(topUrl);
  for (const f of facts) {
    if (!f.inTop) inTop = false;
    if (checkoutLikeUrl(f.formAction) || checkoutLikeUrl(f.frameUrl)) checkout = true;
  }
  for (const f of facts) {
    for (const n of [f.name, f.text]) if (n && !names.includes(n)) names.push(n);
    const payFrame = !f.inTop && (await isPaymentFrameUrl(f.frameUrl));
    let cardForm = f.cardForm;
    for (const src of f.formFrames) if (src && !src.startsWith('about:') && (await isPaymentFrameUrl(src.startsWith('//') ? `https:${src}` : src))) cardForm = true;
    if (f.viaEnter) {
      // Enter in a field submits the form: what its default button says; a card form pays with or without a button
      if ((f.submit && [f.name, f.text, f.full].some(finalWords)) || cardForm || payFrame) finalPay = true;
      if (f.noForm && checkout) unnamed = true; // a key handler on a checkout page: unknown, ask
      continue;
    }
    if (f.choice) continue; // radio, checkbox, option, tab, switch (and their labels): choosing is not paying
    if (/^(textbox|combobox|searchbox|slider|spinbutton|listbox)$/.test(f.role)) continue;
    const buttonish = f.submit || BUTTONISH.test(f.role);
    // pay words: a button's every word (hidden padding cannot push "Place order" out); anything else (a product card
    // link "… pay in 3 …") only by a short name
    const words = buttonish ? [f.name, f.text, f.full] : [f.name.length <= 60 ? f.name : '', f.full.length <= 60 ? f.text : ''];
    // a disclosure (an accordion row "Betal med faktura, betal innen 14 dager") is not a pay button unless it submits
    if ((!f.stateful || f.submit) && words.some(finalWords)) finalPay = true;
    const nameless = !f.name && !f.text;
    if (nameless && (f.submit || checkout || cardForm || payFrame)) {
      unnamed = true;
      if (f.submit && (checkout || cardForm || payFrame)) finalPay = true;
    }
    // a card form's own default submit (one-form checkouts keep "Apply coupon" etc. as other buttons) or a submit in a
    // payment-host frame pays
    if (f.submit && f.defaultSubmit && (cardForm || payFrame)) finalPay = true;
    if (payFrame && buttonish && nameless) finalPay = true;
  }
  // P2 M6 (WAVE-M S6): every name (was: the first six, so the element really under the click, which comes last, could be
  // cut and the risky-word check never saw it); only the ask text shortens them (gate.ts describe / truncJson)
  return { finalPay, unnamed, inTop, names, checkout, print: printOf(facts) };
}

/** P2 M5: the identity of what a call acts on: every element's facts (not aria state: hovering opens menus), sorted. */
function printOf(facts: Raw[]): string {
  return facts.map((f) => [f.role, f.name, f.text, (f.full ?? '').slice(0, 300), f.submit, f.defaultSubmit, f.choice, f.cardForm,
    f.formAction ?? '', (f.formDefault ?? []).join('|'), (f.formFrames ?? []).join('|'), f.inTop, f.frameUrl, !!f.viaEnter, !!f.noForm].join('\u0001'))
    .sort().join('\u0002');
}

// ---------------------------------------------------------------- resolving

let selectorOf: ((target: string) => string) | null = null;
async function asSelector(target: string): Promise<string> {
  if (!selectorOf) {
    // the MCP's own rule (targetAsSelector): a locator expression in any client language, or a plain selector.
    // Internal Playwright API (pinned 1.66.0-alpha-2026-11-18); missing after an upgrade = every selector is refused
    // (fail closed) and server/m1.test.ts fails.
    const b = (await import('playwright-core/lib/coreBundle' as string)) as { iso?: { locatorOrSelectorAsSelector?: (lang: string, s: string, testId: string) => string } };
    const f = b.iso?.locatorOrSelectorAsSelector;
    if (!f) throw new Error('Playwright selector parser not found');
    selectorOf = (t: string) => { for (const l of ['javascript', 'python', 'java', 'csharp']) { try { const s = f(l, t, 'data-testid'); if (s) return s; } catch { /* next */ } } return ''; };
  }
  return selectorOf(target);
}

const TIMEOUT = 2500;

/**
 * The task's current page first; another tab only when the target is not on it (refs are per tab). An empty list or
 * one hit. P2 M6: a tab whose count times out is an error (unresolved), not "not on this tab".
 * WAVE-M S5 (open): the MCP may act in another tab than the one Autopilot calls current. Judging
 * every tab where a ref resolves was tried and dropped: refs are small per-snapshot numbers, so a stale background tab
 * (the shop behind a payment popup) would refuse or re-ask clicks in the tab really used. The fix is to follow the
 * MCP's own current tab.
 */
async function locateAll(pages: Page[], target: string): Promise<{ loc: PwLocator; page: Page }[]> {
  if (/^replay:/.test(target)) return [];
  const sel = REF.test(target) ? `aria-ref=${target}` : await asSelector(target);
  if (!sel) return [];
  for (const p of pages) {
    const loc = p.locator(sel);
    const n = await within(loc.count(), TIMEOUT, -1);
    if (n < 0) throw new Error('a tab did not answer'); // P2 M6 (review): fail closed (callers: unresolved)
    if (n > 0) return [{ loc, page: p }];
  }
  return [];
}

/** P2 M6 (WAVE-M S7): more elements match than are judged: the gate cannot know which one acts. */
const MAX_MATCHES = 8;

/** Facts for every element the locator matches. Null when one cannot be read; 'many' when more than 8 match (P2 M6). */
async function factsOf(loc: PwLocator, mode: 'click' | 'select' | 'submit'): Promise<Raw[] | null | 'many'> {
  // element handles, not evaluateAll: the aria-ref engine answers count() and single lookups but an empty evaluateAll
  const hs = await within(loc.elementHandles(), TIMEOUT, null);
  if (!hs || !hs.length) return null;
  if (hs.length > MAX_MATCHES) { for (const h of hs) void h.dispose().catch(() => {}); return 'many'; } // P2 M6 (WAVE-M S7): was: the first 8, the rest never judged
  const out: Raw[] = [];
  try {
    for (const h of hs) {
      const r = await within(h.evaluate(fn<(e: Element, m: string) => unknown[]>(FACTS_ONE_JS), mode), TIMEOUT, null as unknown[] | null);
      if (!r || !r.length) return null;
      out.push(...(r as Raw[]));
    }
  } finally { for (const h of hs) void h.dispose().catch(() => {}); }
  return out;
}

/** Facts for whatever has focus on this page, following the focus into iframes (Enter / Space act there). */
async function focusFacts(page: Page, spaceOnly = false): Promise<Raw[] | null> {
  let frame: Frame | null = page.mainFrame();
  for (let depth = 0; frame && depth < 6; depth++) {
    const h = await within(frame.evaluateHandle(fn<() => Element | null>(ACTIVE_JS)), TIMEOUT, null);
    if (h === null) return null;
    const el = h.asElement() as ElementHandle<Element> | null;
    if (!el) { await h.dispose().catch(() => {}); return []; } // nothing focused: Enter does nothing
    try {
      if (await within(el.evaluate(fn<(e: Element) => boolean>(IS_FRAME_JS)), TIMEOUT, null as boolean | null)) {
        frame = await within(el.contentFrame(), TIMEOUT, null);
        if (!frame) return null;
        continue;
      }
      const field = await within(el.evaluate(fn<(e: Element) => boolean>(FIELD_JS)), TIMEOUT, null as boolean | null);
      if (field === null) return null;
      if (field && spaceOnly) return []; // P2 M5: typed spaces in a text field are text
      // a focused button is pressed by Enter/Space like a click (no hit test: keys need no pointer)
      const r = await within(el.evaluate(fn<(e: Element, m: string) => unknown[]>(FACTS_ONE_JS), field ? 'submit' : 'select'), TIMEOUT, null as unknown[] | null);
      return r ? (r as Raw[]) : null;
    } finally { void el.dispose().catch(() => {}); }
  }
  return null;
}

/** The task's current page, then the other open tabs of its context. */
async function pagesFor(taskId?: string): Promise<Page[] | 'none' | 'lost'> {
  const p = await taskPage(taskId);
  if (p === 'none' || p === 'lost') return p;
  try { return [p, ...p.context().pages().filter((x) => x !== p && !x.isClosed())]; } catch { return [p]; }
}

/** P2 T2: the money amounts a page's top document shows (Playwright's own world reads the text, not page script). */
async function pageAmountsOf(page: Page): Promise<string | undefined> {
  const text = await within(page.locator('body').innerText({ timeout: TIMEOUT }), TIMEOUT + 500, null as string | null);
  if (text === null) return undefined;
  return amountsShown(moneyIn(text));
}
/**
 * P2 T2 (review): the readings joined for the processor pay check, once each. Past 60, the largest readings and one
 * reading of every other currency shown are kept (the check refuses an amount over the approved total or any other
 * currency: the cut never drops the reading that refuses).
 */
export function amountsShown(all: { value: number; currency?: string; raw: string }[], max = 60): string {
  const once = [...new Map(all.map((a) => [a.raw, a])).values()];
  if (once.length <= max) return once.map((a) => a.raw).join(' | ');
  const top = new Set([...once].sort((a, b) => b.value - a.value).slice(0, max));
  for (const a of once) if (![...top].some((x) => (x.currency ?? '') === (a.currency ?? ''))) top.add(a);
  return once.filter((a) => top.has(a)).map((a) => a.raw).join(' | ');
}

async function judgeActs(acts: Act[], pages: Page[]): Promise<Truth> {
  const all: Raw[] = [];
  let topUrl = pages[0]?.url() ?? '';
  let topPage: Page | undefined = pages[0]; // P2 T2
  let onlyText = acts.length > 0; // P2 M5: every act was typing into a text field (nothing to judge)
  const many = (t: string) => ({ state: 'unresolved' as const, why: `“${t.slice(0, 60)}” matches more than ${MAX_MATCHES} elements; use a ref from a fresh snapshot` }); // P2 M6 (WAVE-M S7)
  for (const a of acts) {
    if (a.kind === 'refuse') return { state: 'unresolved', why: a.why };
    if (a.kind === 'focus') {
      const f = await focusFacts(pages[0], a.spaceOnly === true); // WAVE-M S5 (open): the current tab only
      if (f === null) return { state: 'unresolved', why: 'the focused element could not be read' };
      all.push(...f);
      if (!a.spaceOnly || f.length) onlyText = false;
      continue;
    }
    if (a.kind === 'typed') {
      // P2 M5 (WAVE-M B2): what the keys land in. A text field: plain typing (with submit: its form, as Enter). Anything
      // else (a button, a link): the keys press it, judged like a click on it.
      let hits: { loc: PwLocator; page: Page }[];
      try { hits = await locateAll(pages, a.target); } catch { return { state: 'unresolved', why: `“${a.target.slice(0, 60)}” could not be read as a ref or selector` }; }
      if (!hits.length) return { state: 'unresolved', why: `“${a.target.slice(0, 60)}” is not on the page now` };
      for (const hit of hits) {
        const hs = await within(hit.loc.elementHandles(), TIMEOUT, null);
        if (!hs || !hs.length) return { state: 'unresolved', why: `“${a.target.slice(0, 60)}” could not be read` };
        let fields = true;
        try {
          if (hs.length > MAX_MATCHES) return many(a.target); // P2 M6 (WAVE-M S7)
          for (const h of hs) {
            const f = await within(h.evaluate(fn<(e: Element) => boolean>(FIELD_JS)), TIMEOUT, null as boolean | null);
            if (f === null) return { state: 'unresolved', why: `“${a.target.slice(0, 60)}” could not be read` };
            if (!f) fields = false;
          }
        } finally { for (const h of hs) void h.dispose().catch(() => {}); }
        if (fields && !a.submit) continue;
        onlyText = false;
        topUrl = hit.page.url();
        topPage = hit.page; // P2 T2
        const f = await factsOf(hit.loc, fields ? 'submit' : 'select');
        if (f === 'many') return many(a.target);
        if (!f) return { state: 'unresolved', why: `“${a.target.slice(0, 60)}” could not be read` };
        all.push(...f);
      }
      continue;
    }
    onlyText = false;
    let hits: { loc: PwLocator; page: Page }[];
    try { hits = await locateAll(pages, a.target); } catch { return { state: 'unresolved', why: `“${a.target.slice(0, 60)}” could not be read as a ref or selector` }; }
    if (!hits.length) return { state: 'unresolved', why: `“${a.target.slice(0, 60)}” is not on the page now` };
    for (const hit of hits) {
      topUrl = hit.page.url();
      topPage = hit.page; // P2 T2
      const f = await factsOf(hit.loc, a.kind === 'submit' ? 'submit' : a.as);
      if (f === 'many') return many(a.target);
      if (!f) return { state: 'unresolved', why: `“${a.target.slice(0, 60)}” could not be read` };
      if (f.some((x) => x.covered)) return { state: 'unresolved', why: `“${a.target.slice(0, 60)}” is hidden or covered by another element` };
      all.push(...f);
    }
  }
  if (onlyText) return { state: 'none' };
  // P2 T2: where the element is, and for a final pay on a processor checkout page the amounts the page shows (the
  // purchase gate checks them against the approval; absent = unreadable, which it refuses there)
  const v = await classify(all, topUrl);
  v.top = topUrl;
  let host = '';
  try { host = new URL(topUrl).hostname; } catch { /* about:blank */ }
  if (v.finalPay && topPage && isProcessorHostName(host)) { const amounts = await pageAmountsOf(topPage); if (amounts !== undefined) v.pageAmounts = amounts; }
  return { state: 'resolved', ...v };
}

// ---------------------------------------------------------------- the view

const LABEL_KEYS = ['element', 'action_summary', 'description', 'name', 'label', 'startElement', 'endElement'];

/**
 * A copy of the input whose labels are the page's: `element` = the element's own name (a non-reversible one when the
 * names disagree, so "Add to cart" on a "Kjøp" button is not a reversible click), `page_names` = its other names (the
 * risky-word check reads every string), no model description, no target string. The browser never gets this object.
 */
function viewOf(tool: string, input: Input, v: Verdict): Input {
  const out: Input = { ...input };
  for (const k of LABEL_KEYS) delete out[k];
  delete out.target; delete out.ref; delete out.startTarget; delete out.endTarget;
  const t = short(tool);
  if (/click|check|drag/.test(t) || /click/.test(String(input.action ?? ''))) delete out.text;
  const notRev = v.names.find((n) => !isReversibleClick('browser_click', { element: n }));
  out.element = notRev ?? v.names[0] ?? '';
  const rest = v.names.filter((n) => n !== out.element);
  if (rest.length) out.page_names = rest.join(' | ');
  if (Array.isArray(input.fields)) out.fields = (input.fields as Input[]).map((f) => { const c = { ...f }; delete c.target; delete c.ref; return c; });
  return out;
}

const done = (truth: Truth, tool: string, input: Input): { truth: Truth; view: Input } => {
  if (truth.state !== 'resolved') return { truth, view: input };
  const view = viewOf(tool, input, truth);
  markJudgedFinal(view, truth.finalPay);
  if (truth.top) markJudgedPage(view, { url: truth.top, ...(truth.pageAmounts !== undefined ? { amounts: truth.pageAmounts } : {}) }); // P2 T2
  return { truth, view };
};

/**
 * The gate's entry point: the page truth for this call and the view to classify (the input itself when there is
 * nothing to judge or no page). Never throws: an error is `unresolved`.
 */
export async function judgeInput(taskId: string | undefined, tool: string, input: Input): Promise<{ truth: Truth; view: Input }> {
  const pre = replayed.get(input);
  if (pre) return done(await pre, tool, input);
  const out = await judgeFresh(taskId, tool, input);
  gateJudged.set(input, out.truth); // P2 M5: the latest judgement of this exact input, for the check right before the click
  return out;
}
async function judgeFresh(taskId: string | undefined, tool: string, input: Input): Promise<{ truth: Truth; view: Input }> {
  try {
    const batch = isBatch(input);
    const steps = batch ? (input.actions as { name?: string; input?: Input }[]).map((a) => ({ tool: String(a?.name ?? ''), input: a?.input ?? {} })) : [{ tool, input }];
    const acts = steps.map((s) => actsOf(s.tool, s.input));
    if (!acts.some((a) => a.length)) return { truth: { state: 'none' }, view: input };
    if (BROWSER !== 'playwright' && !testPages) return { truth: { state: 'blind' }, view: input };
    const server = /^mcp__(.+?)__/.exec(tool)?.[1] ?? '';
    if (/chrome/i.test(server) && !/playwright/i.test(server)) return { truth: { state: 'blind' }, view: input }; // the user's own Chrome
    const pages = await pagesFor(taskId);
    if (pages === 'none') return { truth: { state: 'blind' }, view: input };
    if (pages === 'lost' || !pages.length) return { truth: { state: 'unresolved', why: 'Autopilot cannot see the browser page right now' }, view: input };
    // a batch acts on a page its own earlier steps change: judging up front means nothing
    // P2 M5: plain typing steps do not count
    if (batch && acts.filter((a) => a.some((x) => !(x.kind === 'typed' && !x.submit))).length > 1) return { truth: { state: 'unresolved', why: 'a batch with more than one click/submit step cannot be checked against the page' }, view: input };
    const truth = await judgeActs(acts.flat(), pages);
    if (truth.state !== 'resolved') return { truth, view: input };
    if (!batch) return done(truth, tool, input);
    const view = { ...input, actions: steps.map((s, i) => (acts[i].length ? { name: s.tool, input: viewOf(s.tool, s.input, truth) } : (input.actions as unknown[])[i])) };
    markJudgedFinal(view, truth.finalPay);
    for (const [i, a] of (view.actions as { input?: Input }[]).entries()) if (acts[i].length && a?.input) markJudgedFinal(a.input, truth.finalPay);
    if (truth.top) markJudgedPage(view, { url: truth.top }); // P2 T2 (a batch never pays: no amounts)
    return { truth, view };
  } catch (e) {
    return { truth: { state: 'unresolved', why: `the page could not be checked (${String((e as Error)?.message ?? e).slice(0, 80)})` }, view: input };
  }
}

// ---------------------------------------------------------------- P2 M4: where a typed secret lands
// @playwright/mcp 0.0.86 prefixes refs with the frame's sequence number ("f5e12"): in a browser kept from an earlier
// session the TOP page's refs carry a prefix too, so the shape of a ref says nothing about iframes. The vault and the
// wallet ask the page instead: the field the placeholder is typed into is resolved (aria-ref / selector, as the MCP
// does) and its own frame (top or not, and that frame's URL) decides.

/** One typing part of a call that carries a placeholder: the field it names and the part's own text (its placeholders). */
export type TypedPart = { target: string; text: string };
export type FieldFrame = { inTop: boolean; frameUrl: string };
export type FieldTruth =
  | { state: 'blind' }
  | { state: 'unresolved'; why: string }
  | { state: 'resolved'; fields: (TypedPart & { frames: FieldFrame[] })[] };

// press_sequentially is not here: in @playwright/mcp 0.0.86 it types into whatever has focus (no target), so a target
// named next to it proves nothing; a placeholder in it is refused when a page exists
const TYPE_TOOL = /^(browser_)?(type|fill)$/;

/** The typing parts of a call that carry a placeholder (`has`), or why the call cannot be checked. */
export function typedParts(tool: string, input: Input, has: (v: unknown) => boolean): TypedPart[] | string {
  if (!has(input)) return [];
  if (isBatch(input)) {
    const rest = { ...input }; delete rest.actions;
    if (has(rest)) return 'a placeholder outside the batch steps';
    const out: TypedPart[] = [];
    for (const a of input.actions as { name?: string; input?: Input }[]) {
      if (!has(a)) continue;
      if (has(a?.name)) return 'a placeholder in a step name';
      const r = typedParts(String(a?.name ?? ''), a?.input ?? {}, has);
      if (typeof r === 'string') return r;
      out.push(...r);
    }
    return out;
  }
  const t = short(tool);
  if (/fill_form/.test(t)) {
    const rest = { ...input }; delete rest.fields;
    if (has(rest)) return 'a placeholder outside the form fields';
    const out: TypedPart[] = [];
    for (const f of Array.isArray(input.fields) ? (input.fields as Input[]) : []) {
      if (!has(f)) continue;
      const v = targetOf(f ?? {});
      if (v === null) return 'a form field names two different elements';
      if (!v) return 'a form field without an element ref';
      out.push({ target: v, text: JSON.stringify(f) });
    }
    return out;
  }
  if (TYPE_TOOL.test(t)) {
    const v = targetOf(input);
    if (v === null) return 'the call names two different elements';
    if (!v) return 'no field was named (a snapshot ref is needed)';
    return [{ target: v, text: JSON.stringify(input) }];
  }
  return 'placeholders go only into a field (a type or fill call with a snapshot ref)';
}

/** () => this frame: top or not, and its URL (for the element's own document). */
const FRAME_OF_JS = `() => ({ inTop: window === window.top, frameUrl: location.href })`;

/**
 * P2 M4: the real frame of every field a placeholder is typed into. 'blind' = no Autopilot page can exist (Claude in
 * Chrome; the browser never started): the caller keeps its old rules. Anything that cannot be found or read is
 * 'unresolved' (callers handling secrets refuse). Never throws.
 */
export async function typedFieldFrames(taskId: string | undefined, tool: string, input: Input, has: (v: unknown) => boolean): Promise<FieldTruth> {
  try {
    if (BROWSER !== 'playwright' && !testPages) return { state: 'blind' };
    const server = /^mcp__(.+?)__/.exec(tool)?.[1] ?? '';
    if (/chrome/i.test(server) && !/playwright/i.test(server)) return { state: 'blind' };
    const parts = typedParts(tool, input, has);
    const pages = await pagesFor(taskId);
    if (pages === 'none') return { state: 'blind' };
    if (typeof parts === 'string') return { state: 'unresolved', why: parts };
    if (pages === 'lost' || !pages.length) return { state: 'unresolved', why: 'Autopilot cannot see the browser page right now' };
    const fields: (TypedPart & { frames: FieldFrame[] })[] = [];
    for (const p of parts) {
      const what = `“${p.target.slice(0, 60)}”`;
      if (/^replay:/.test(p.target)) return { state: 'unresolved', why: `${what} is not a ref or selector` };
      let sel: string;
      try { sel = REF.test(p.target) ? `aria-ref=${p.target}` : await asSelector(p.target); } catch { sel = ''; }
      if (!sel) return { state: 'unresolved', why: `${what} could not be read as a ref or selector` };
      // every tab where it resolves (frame numbers are per tab: "f3e12" can be a top field in one tab and an iframe
      // field in another; the MCP types in its own current tab), and every match must pass
      const frames: FieldFrame[] = [];
      for (const pg of pages) {
        const loc = pg.locator(sel);
        // an error = not in this tab (an aria-ref whose frame number this tab does not have throws); a timeout = unknown
        const n = await within(loc.count().catch(() => 0), TIMEOUT, -1);
        if (n < 0) return { state: 'unresolved', why: `${what} could not be looked up in every tab` };
        if (n === 0) continue;
        const hs = await within(loc.elementHandles(), TIMEOUT, null);
        if (!hs || !hs.length) return { state: 'unresolved', why: `${what} could not be read` };
        try {
          if (hs.length > 8) return { state: 'unresolved', why: `${what} matches too many elements` };
          for (const h of hs) {
            const f = await within(h.evaluate(fn<() => FieldFrame>(FRAME_OF_JS)), TIMEOUT, null as FieldFrame | null);
            if (!f || typeof f.inTop !== 'boolean' || typeof f.frameUrl !== 'string') return { state: 'unresolved', why: `${what} could not be read` };
            frames.push(f);
          }
        } finally { for (const h of hs) void h.dispose().catch(() => {}); }
      }
      if (!frames.length) return { state: 'unresolved', why: `${what} is not on the page now` };
      fields.push({ ...p, frames });
    }
    return { state: 'resolved', fields };
  } catch (e) {
    return { state: 'unresolved', why: `the page could not be checked (${String((e as Error)?.message ?? e).slice(0, 80)})` };
  }
}

// ---------------------------------------------------------------- P2 M5: blind mode fails closed for money
// With no page Autopilot can check (Claude in Chrome acts in the user's own Chrome; Autopilot's browser never started),
// the only facts are the model's own words and the page URL Autopilot last saw. A mislabelled click ("Close banner" on
// Place order) cannot be caught there, so any acting call that COULD be a pay / place-order / confirm step asks the
// user, whatever the site scope or Strict mode says.

/** Words that could name a money step (pay, order, confirm, approve, continue to payment...), any language we know. */
const MONEYISH = /(?<![\p{L}\p{N}_])(pay|paid|payment|checkout|check out|buy|purchase|order|orders|place|submit|send|confirm|complete|finish|proceed|continue|next|approve|authori[sz]e|verify|accept|agree|subscribe|donate|bid|book|reserve|kjøp|kjøpe|betal|betale|betaling|bestill|bestilling|ordre|bekreft|godkjenn|fullfør|gjennomfør|fortsett|neste|kasse|kassen|send inn|abonner|bezahlen|kaufen|bestellen|bestätigen|weiter|payer|commander|confirmer|pagar|comprar|confirmar|ok|okay|yes|ja|done|apply|upgrade|transfer|top up|renew|join|köp|betala|beställ|slutför|acheter|valider|finalizar|pedido)(?![\p{L}\p{N}_])/iu;
const BLIND_LABEL_KEYS = ['element', 'action_summary', 'description', 'name', 'label', 'text', 'key', 'value', 'ref', 'target'];

/** Every label-ish string of a call (and of each batch step). */
function blindLabels(input: Input, out: string[] = []): string[] {
  for (const k of BLIND_LABEL_KEYS) { const v = input[k]; if (typeof v === 'string' && v.trim()) out.push(v.trim()); }
  if (Array.isArray(input.actions)) for (const a of input.actions as { name?: string; input?: Input }[]) blindLabels(a?.input ?? {}, out);
  if (Array.isArray(input.fields)) for (const f of input.fields as Input[]) blindLabels(f ?? {}, out);
  return out;
}

/** Does this call act (click, drag, select, submit, Enter/Space), in itself or in a batch step? */
export function isActingCall(tool: string, input: Input): boolean {
  if (isBatch(input)) return (input.actions as { name?: string; input?: Input }[]).some((a) => actsOf(String(a?.name ?? ''), a?.input ?? {}).length > 0);
  return actsOf(tool, input).length > 0;
}

/**
 * P2 M5: in blind mode, why this acting call could be a money step (the ask text), or null. Could be = a label with a
 * pay/order/confirm/continue word, a call with no label at all, or a page Autopilot last saw that is a checkout,
 * payment or 3-D Secure page (or no page seen at all and no label). Over-asking is the safe side here.
 */
export async function blindMoneyReason(tool: string, input: Input, pageUrl: string | undefined): Promise<string | null> {
  // typing counts only when it can press something blind: a submit / newline, or nothing but spaces (Space on a focused
  // button). A typed sentence with spaces is typing (in blind mode the focus cannot be read; documented residual).
  const blindActs = (t: string, i: Input) => {
    const text = String(i.text ?? i.value ?? '');
    return actsOf(t, i).some((a) => a.kind === 'typed' ? (a.submit || (a.spaces && !text.trim())) : a.kind === 'focus' && a.spaceOnly ? !text.trim() : true);
  };
  const acting = isBatch(input) ? (input.actions as { name?: string; input?: Input }[]).some((a) => blindActs(String(a?.name ?? ''), a?.input ?? {})) : blindActs(tool, input);
  if (!acting) return null;
  const labels = blindLabels(input).filter((s) => !REF.test(s) && !ENTERISH.test(s.split(/[+ ]/).pop() ?? '')); // a bare ref or key name says nothing
  const split = (s: string) => s.replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2').replace(/[-_#.[\]=>"'():]+/g, ' '); // "#placeOrderBtn" -> "place Order Btn"
  if (labels.some((s) => MONEYISH.test(s) || MONEYISH.test(split(s)) || finalWords(s) || finalWords(split(s)))) return 'its description could be a pay / place-order / confirm step';
  if (pageUrl && (checkoutLikeUrl(pageUrl) || (await isPaymentFrameUrl(pageUrl)))) return 'the page looks like a checkout or payment page';
  if (!labels.length) return pageUrl ? 'it has no description' : 'it has no description and the page is unknown';
  return null;
}

/** P2 M5: could this text name a money step (pay, order, confirm...)? */
export function moneyWords(s: string): boolean {
  const split = s.replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2').replace(/[-_#.[\]=>"'():]+/g, ' ');
  return MONEYISH.test(s) || MONEYISH.test(split) || finalWords(s) || finalWords(split);
}
/** P2 M5: does this text read as a final pay / place-order step? */
export const finalPayWords = (s: string) => finalWords(s);

// ---------------------------------------------------------------- P2 M5 (WAVE-M S1): the open JavaScript dialog
type DialogInfo = { type: string; message: string; at: number } | null;
let testDialog: (() => DialogInfo) | null = null;
/** tests: where the newest dialog comes from (null = the browser host). */
export function _setDialogSource(f: (() => DialogInfo) | null) { testDialog = f; }
/** The newest dialog a page of Autopilot's browser opened in the last 10 minutes, or null (none, or unknown). */
export async function lastDialog(): Promise<DialogInfo> {
  try {
    const d = testDialog ? testDialog() : (BROWSER === 'playwright' ? (await import('./browser-host.js')).getBrowserHost().lastDialog() : null);
    return d && Date.now() - d.at < 10 * 60_000 ? d : null;
  } catch { return null; }
}

/** Did the page change between two judgements in a way that matters (a final pay, an unnamed control, other names)? */
export function truthChanged(a: Truth, b: Truth): boolean {
  if (a.state !== b.state) return true;
  if (a.state !== 'resolved' || b.state !== 'resolved') return false;
  return (b.finalPay && !a.finalPay) || (b.unnamed && !a.unnamed) || b.names.join('|') !== a.names.join('|');
}

// ---------------------------------------------------------------- P2 M5: the element right before the click
// M1 judged the element when the gate ran; an approval wait was re-checked, but the page could still swap the button
// (new text, a new form, a different node under the same selector) between the gate's look and the MCP's own click.
// Two layers close that window:
//   1. armBeforeAct (guard.pre, after the whole permission chain allowed the call): first a click guard is armed in the
//      element's own document, THEN the element is judged again and must match the gate's judgement exactly (every fact
//      of every element: role, names, all text, form, submit, frame). A swap before arming is seen by the re-judge; a
//      swap after arming is seen by the click guard. Anything that cannot be re-checked or armed is refused.
//   2. the click guard (in the page, capture phase on the frame's window): every trusted pointer/mouse/click/submit
//      event until the tool returns must land inside the armed element, and every control on the way from the event
//      target up to it must still look exactly as it did when armed (tag, role, type, names, text, value of buttons,
//      href, form action, inline handler, id). Otherwise the event is cancelled (preventDefault +
//      stopImmediatePropagation) together with the rest of that gesture, and the tool result says the click was stopped.
//      A gesture that passed its first event keeps passing for 1.5 s (a button that says "Processing…" on mousedown is
//      not a swap). disarmAfterAct (guard post) removes it; it also expires by itself after 15 s.
// Residual (documented in M5.md): a page script that already listens on the same window in the capture phase runs
// before the guard (it could stop the event from reaching the guard, while the browser's default action still runs);
// page JavaScript can also make any element do anything when clicked. Autopilot checks the element, not the page's code.

const gateJudged = new WeakMap<object, Truth>();
type Armed = { frame: Frame; token: string };
const armedBy = new Map<string, { list: Armed[]; toolUseId?: string }>();
const GUARD_TTL_MS = 15_000;

/** (el, [token, ttl]) => arms (or extends) the click guard of this element's document. Plain JS (see FACTS_ONE_JS). */
const ARM_JS = String.raw`(el, args) => {
  const token = args[0], ttl = args[1];
  const KEY = Symbol.for('autopilot.clickGuard');
  const ACT = 'button, input, select, textarea, a[href], label, summary, option, [role], [onclick], [tabindex], [contenteditable]';
  // controls that could take the click (a tooltip, image or status text appearing on hover is not one)
  const CTL = 'button, input, select, textarea, a[href], label, summary, [role=button], [role=link], [role=menuitem], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=option], [onclick]';
  const T = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 300);
  const BTN = /^(submit|button|reset|image)$/i;
  const fp = (e) => {
    const f = e.form || (e.closest ? e.closest('form') : null);
    const at = (n) => e.getAttribute ? (e.getAttribute(n) || '') : '';
    return [e.tagName, at('role'), at('type'), at('aria-label'), at('aria-labelledby'), at('title'), at('alt'),
      T(e.textContent), (e.tagName === 'BUTTON' || (e.tagName === 'INPUT' && BTN.test(at('type')))) ? T(e.value) : '',
      at('href'), at('formaction'), at('onclick'), at('name'), e.id || '', f ? (f.getAttribute('action') || '') + '|' + (f.id || '') + '|' + (f.getAttribute('method') || '') : ''].join('\u0001');
  };
  let g = window[KEY];
  if (!g || g.token !== token) {
    if (g && g.off) g.off();
    const roots = new Set(), prints = new Map();
    const st = { until: Date.now() + ttl, pass: 0, block: 0, blocked: null };
    const check = (ev) => {
      // the event's path from its innermost target outwards (composedPath crosses shadow roots; a submit: its button's)
      let path;
      if (ev.type === 'submit') {
        if (!ev.submitter) return null; // a form sent with no submit button (a script or Enter): not a click
        path = []; for (let e = ev.submitter; e; e = e.parentNode || e.host) path.push(e);
      } else path = ev.composedPath ? ev.composedPath() : [ev.target];
      const i = path.findIndex((n) => roots.has(n));
      if (i < 0) return 'the click landed on another element than the one Autopilot checked';
      for (const [j, e] of path.entries()) {
        if (!e || e.nodeType !== 1) continue;
        const want = prints.get(e);
        if (want !== undefined) { if (fp(e) !== want) return 'the element changed after Autopilot checked it'; }
        else if (j <= i && e.matches && e.matches(CTL)) return 'a new control appeared where Autopilot checked the element';
      }
      return null;
    };
    const cancel = (ev) => { ev.preventDefault(); ev.stopImmediatePropagation(); };
    const h = (ev) => {
      const now = Date.now();
      if (now > st.until) { off(); return; }
      if (!ev.isTrusted) return;
      if (now < st.block) return cancel(ev);
      if (now < st.pass) return;
      const why = check(ev);
      if (why) { st.blocked = st.blocked || why; st.block = now + 1500; cancel(ev); } else st.pass = now + 1500;
    };
    const TYPES = ['pointerdown', 'mousedown', 'touchstart', 'pointerup', 'mouseup', 'touchend', 'click', 'dblclick', 'auxclick', 'contextmenu', 'submit'];
    for (const ty of TYPES) window.addEventListener(ty, h, { capture: true });
    const off = () => { for (const ty of TYPES) window.removeEventListener(ty, h, { capture: true }); if (window[KEY] === g) delete window[KEY]; };
    const add = (e) => {
      const list = [e];
      if (e.tagName === 'LABEL' && e.control) list.push(e.control);
      for (const x of list) {
        roots.add(x); prints.set(x, fp(x));
        for (const d of [...x.querySelectorAll(CTL)].slice(0, 200)) prints.set(d, fp(d));
        // its activation ancestors (a ref on a span inside a button: the button's type, form and names count too)
        for (let a = x.parentNode || x.host; a && a.nodeType === 1 && a !== document.body && a !== document.documentElement; a = a.parentNode || a.host)
          if (a.matches(CTL) || a.tagName === 'FORM') prints.set(a, fp(a));
      }
    };
    g = { token, add, off, blocked: () => st.blocked };
    Object.defineProperty(window, KEY, { value: g, configurable: true, enumerable: false, writable: true });
  }
  g.add(el);
  return true;
}`;
/** (token) => the guard's verdict (null = nothing stopped) and removes it; 'gone' when it is not there. */
const DISARM_JS = `(token) => { const g = window[Symbol.for('autopilot.clickGuard')]; if (!g || g.token !== token) return 'gone'; const b = g.blocked(); g.off(); return b; }`;

async function disarm(list: Armed[]): Promise<string | null> {
  let stopped: string | null = null;
  for (const a of list) {
    try {
      if (a.frame.isDetached()) continue;
      const r = await within(a.frame.evaluate(fn<(t: string) => string | null>(DISARM_JS), a.token), TIMEOUT, 'gone' as string | null);
      if (r && r !== 'gone' && !stopped) stopped = r;
    } catch { /* navigated away: the guard went with the document */ }
  }
  return stopped;
}

/**
 * P2 M5, guard.pre after the permission chain allowed `input`: arm the click guard, then judge the element again; it
 * must be exactly what the gate judged. Returns a deny message, or null (go on; also when the gate did not judge this
 * input against a page: blind, nothing to judge, replay).
 */
export async function armBeforeAct(taskId: string | undefined, tool: string, input: Input, toolUseId?: string): Promise<string | null> {
  const key = taskId ?? '';
  // a guard left by an earlier call (its tool failed, so no post hook ran) goes first, whatever this call is
  const old = armedBy.get(key);
  if (old) { armedBy.delete(key); await disarm(old.list); }
  let prev = gateJudged.get(input);
  // no judgement for this exact object (a wrapper copied the input): judge now; the guard still covers arm -> click
  if (!prev && !replayed.has(input) && actsOf(tool, input).some((a) => a.kind === 'target')) prev = (await judgeFresh(taskId, tool, input)).truth;
  if (!prev || prev.state !== 'resolved') return null;
  const changed = 'The page changed between Autopilot\'s check and the click (the element is not what was checked now). Nothing was clicked: take a fresh snapshot and try again.';
  try {
    const acts = isBatch(input) ? [] : actsOf(tool, input);
    const a = acts.length === 1 ? acts[0] : null;
    const armed: Armed[] = [];
    if (a && a.kind === 'target' && a.as === 'click' && !/drag/.test(short(tool))) {
      const pages = await pagesFor(taskId);
      if (pages === 'none' || pages === 'lost' || !pages.length) return changed;
      const hits = await locateAll(pages, a.target);
      if (!hits.length) return changed;
      const token = `ap${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      for (const hit of hits) {
        const hs = await within(hit.loc.elementHandles(), TIMEOUT, null);
        if (!hs || !hs.length || hs.length > MAX_MATCHES) { if (hs) for (const h of hs) void h.dispose().catch(() => {}); await disarm(armed); return changed; }
        try {
          for (const h of hs) {
            const ok = await within(h.evaluate(fn<(e: Element, x: [string, number]) => boolean>(ARM_JS), [token, GUARD_TTL_MS] as [string, number]), TIMEOUT, false);
            const frame = await within(h.ownerFrame(), TIMEOUT, null);
            if (frame && !armed.some((x) => x.frame === frame)) armed.push({ frame, token });
            if (!ok || !frame) { await disarm(armed); return changed; }
          }
        } finally { for (const h of hs) void h.dispose().catch(() => {}); }
      }
      armedBy.set(key, { list: armed, toolUseId });
    }
    const again = await judgeFresh(taskId, tool, input);
    gateJudged.set(input, again.truth);
    if (again.truth.state !== 'resolved' || again.truth.print !== prev.print) {
      armedBy.delete(key);
      await disarm(armed);
      return changed;
    }
    return null;
  } catch {
    const left = armedBy.get(key);
    if (left) { armedBy.delete(key); await disarm(left.list); }
    return changed;
  }
}

/**
 * P2 M5, guard post: remove this task's click guard; why it stopped THIS call's click (`toolUseId` must match the
 * arming call when both are known), or null.
 */
export async function disarmAfterAct(taskId: string | undefined, toolUseId?: string): Promise<string | null> {
  const key = taskId ?? '';
  const g = armedBy.get(key);
  if (!g) return null;
  armedBy.delete(key);
  const stopped = await disarm(g.list);
  return g.toolUseId && toolUseId && g.toolUseId !== toolUseId ? null : stopped;
}

// ---------------------------------------------------------------- replay

const replayed = new WeakMap<object, Promise<Truth>>();
type StepLike = { kind: string; finalPay?: boolean; key?: string; target?: { role: string; name: string; exact?: boolean; nth?: number; counted?: boolean; frames: { origin: string; title?: string; name?: string }[];
  within?: { role: string; name?: string; text?: string; exact?: boolean; nth?: number } /* P2 M6 (WAVE-M S7) */ } };

/**
 * server/learn/replay.ts (one line, before guard.pre): judge the elements the step's own locator (role + name in its
 * frame chain: a superset of the one replay picks) matches on the live page, waiting up to `waitMs` for them, and
 * register the verdict for this input. A learned final-pay step stays final whatever the page says. Returns the same
 * input object. When the element never shows up it throws a plain error, which replay reports as a failed (repairable)
 * step, not as a guard denial.
 */
export async function replayTruth(input: Input, page: Page, step: StepLike, name: string, waitMs = 5000, resolveText: (s: string) => string = (s) => s /* P2 M6: the scope's templates */): Promise<Input> {
  let missingWhy = ''; // P2 M6
  const truth = await (async (): Promise<Truth | 'missing'> => {
    try {
      if (step.kind === 'goto' || step.kind === 'llm' || step.kind === 'fill') return { state: 'none' };
      if (step.kind === 'press' && !keyActs(String(step.key ?? ''))) return { state: 'none' }; // P2 M5: the same key rule as the gate
      const final = (v: Verdict): Truth => ({ state: 'resolved', ...v, finalPay: v.finalPay || step.finalPay === true });
      if (!step.target) { // a page-level Enter / Space
        const f = await focusFacts(page);
        if (f === null) return { state: 'unresolved', why: 'the focused element could not be read' };
        return final(await classify(f, page.url()));
      }
      const deadline = Date.now() + waitMs;
      // a key on a target: the form it submits and the control itself (a focused button is pressed), worst counts
      const modes: ('click' | 'select' | 'submit')[] = step.kind === 'press' ? ['submit', 'select'] : step.kind === 'select' ? ['select'] : ['click'];
      const tg = step.target;
      type Role = Parameters<Page['getByRole']>[0];
      for (;;) {
        const facts: Raw[] = [];
        // P2 M6 (review): this round does not show the one element replay would click (a scope that is not exactly one,
        // more than 8 matches): wait like replay does; at the deadline it is a failed step, as replay's own "ambiguous"
        let notReady = '';
        frames: for (const fr of framesFor(page, tg.frames)) {
          // P2 M6 (WAVE-M S7): the step's own scope and nth, as replay resolves it (was: role + name over the whole frame,
          // so a nameless step in a scope matched every element of its role and only the first 8 were judged)
          let root: Frame | PwLocator = fr;
          if (tg.within) {
            let s = fr.getByRole(tg.within.role as Role, tg.within.name ? { name: resolveText(tg.within.name), ...(tg.within.exact ? { exact: true } : {}) } : {});
            if (tg.within.text) s = s.filter({ hasText: resolveText(tg.within.text) });
            const sc = await within(s.count(), TIMEOUT, 0);
            // replay's scopeOf: exactly one scope element, or more than nth (a union of scopes is not what replay clicks in)
            if (typeof tg.within.nth === 'number' ? sc <= tg.within.nth : sc !== 1) { if (sc > 1) notReady = `${sc} ${tg.within.role} elements match the step's scope`; continue; }
            root = typeof tg.within.nth === 'number' ? s.nth(tg.within.nth) : s;
          }
          let loc = root.getByRole(tg.role as Role, name ? { name, ...(tg.exact ? { exact: true } : {}) } : {});
          if (typeof tg.nth === 'number') loc = loc.nth(tg.nth);
          const n = await within(loc.count(), TIMEOUT, 0);
          if (!n) continue;
          if (n > MAX_MATCHES && name && !tg.exact && typeof tg.nth !== 'number') {
            // replay's own pick for a name learned without its count (server/learn/replay.ts element()): the one that starts with it
            const e = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const tries = tg.counted ? [new RegExp(`^\\s*${e}\\s*\\(?\\d{1,4}\\)?\\s*$`, 'i')] : [new RegExp(`^\\s*${e}\\s*$`, 'i'), new RegExp(`^\\s*${e}[\\s\\d()·•|:,.-]*$`, 'i')];
            for (const re of tries) {
              const pre = root.getByRole(tg.role as Role, { name: re });
              if ((await within(pre.count(), TIMEOUT, 0)) === 1) { loc = pre; break; }
            }
          }
          for (const m of modes) {
            const f = await factsOf(loc, m);
            if (f === 'many') { notReady = `more than ${MAX_MATCHES} elements match the step's locator`; break frames; } // P2 M6 (WAVE-M S7)
            if (!f) return { state: 'unresolved', why: 'the step\'s element could not be read' };
            facts.push(...f);
          }
        }
        if (notReady) {
          if (Date.now() > deadline) { missingWhy = notReady; return 'missing'; }
        } else if (facts.some((x) => x.covered)) {
          if (Date.now() > deadline) return { state: 'unresolved', why: 'the step\'s element is hidden or covered' };
        } else if (facts.length) return final(await classify(facts, page.url()));
        else if (Date.now() > deadline) return 'missing';
        await new Promise((r) => setTimeout(r, 200));
      }
    } catch (e) {
      return { state: 'unresolved', why: `the page could not be checked (${String((e as Error)?.message ?? e).slice(0, 80)})` };
    }
  })();
  if (truth === 'missing' && missingWhy) throw Object.assign(new Error(missingWhy), { stepKind: 'ambiguous' }); // P2 M6: replay reports it as its own "ambiguous"
  if (truth === 'missing') throw new Error(`no ${step.target?.role ?? 'element'} named “${name.slice(0, 60)}” on the page`);
  replayed.set(input, Promise.resolve(truth));
  return input;
}

/** Every frame matching the step's frame chain (by origin); a superset of replay's pick. */
function framesFor(page: Page, chain: { origin: string }[]): Frame[] {
  let cur: Frame[] = [page.mainFrame()];
  for (const f of chain.slice(1)) {
    const next: Frame[] = [];
    for (const c of cur) for (const ch of c.childFrames()) {
      let o = '';
      try { o = new URL(ch.url()).origin; } catch { /* none */ }
      if (o === f.origin) next.push(ch);
    }
    cur = next;
  }
  return cur;
}
