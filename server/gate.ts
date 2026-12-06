// Code-enforced permission gate for the operator. Plugged into query({ canUseTool }).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os'; // P2 B3: os.homedir() (HOME is unset on Windows)
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { CreateGate, GateContext, ApprovalRequest } from './types.js';
import { domainOf } from './config.js';
import { purchaseGate, pageDomain, pageUrl, isFinalPayClick, approvedPurchase, approvedPurchases } from './purchase.js'; // [checkout]; P2 E2: pageDomain; P2 H1: isFinalPayClick; P2 M5: pageUrl, approvedPurchase(s)
import { isClearedFinal, isTestOrders, testOrdersGate } from './test-orders.js'; // P2 H1
import { isDestructive, isDryTask, isReversibleClick, isTestHost, personalDataCheck } from './autonomy.js'; // P2 E2; P2 M1: isDryTask
import { blindMoneyReason, checkoutLikeUrl, finalPayWords, isActingCall, judgeInput, lastDialog, moneyWords, truthChanged, type Truth } from './page-truth.js'; // P2 M1; P2 M5: blind mode, dialogs, acting calls
import { readProfile } from './setup.js'; // P2 E2: personal-data check in dry runs

type Input = Record<string, unknown>;

const allow = (input: Input): PermissionResult => ({ behavior: 'allow', updatedInput: input });
const deny = (message: string): PermissionResult => ({ behavior: 'deny', message });

// ---------- paths ----------

function within(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** realpath of the path if it exists, else realpath of the nearest existing ancestor + the rest. */
function realish(p: string): string {
  let cur = path.resolve(p);
  const rest: string[] = [];
  let hops = 0;
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest); } catch { /* keep walking up */ }
    // P2 (found by CI on Windows): a dangling symlink makes realpath fail; follow its target ourselves instead of
    // trusting the link's own location (writing through proj/link -> C:\etc must resolve outside the project).
    try {
      if (hops < 40 && fs.lstatSync(cur).isSymbolicLink()) {
        hops++;
        cur = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
        continue;
      }
    } catch { /* not there: walk up */ }
    const parent = path.dirname(cur);
    if (parent === cur) return path.join(cur, ...rest);
    rest.unshift(path.basename(cur));
    cur = parent;
  }
}

function roots(ctx: GateContext): string[] {
  const r = [ctx.home];
  const pd = ctx.ctl?.task.projectDir;
  if (pd) r.push(pd);
  return r.map(realish);
}

function expandHome(p: string): string {
  // P2 B3: os.homedir() (HOME is unset on Windows, so "~/.ssh" resolved under the home dir); "~\" too
  return p.startsWith('~/') || p.startsWith('~\\') || p === '~' ? path.join(os.homedir(), p.slice(1)) : p;
}

function insideRoots(ctx: GateContext, p: string): boolean {
  const real = realish(path.resolve(ctx.home, expandHome(p)));
  return roots(ctx).some((r) => within(r, real));
}

function isEnvName(base: string): boolean {
  return base.startsWith('.env') && base !== '.env.example';
}

/** Mentions of .env files other than .env.example. */
function mentionsEnv(s: string): boolean {
  for (const m of s.matchAll(/\.env[\w.\-*]*/g)) if (m[0] !== '.env.example') return true;
  return false;
}

/** Non-glob base directory of a glob pattern. */
function globBase(pattern: string): string {
  const parts = pattern.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (/[*?[\]{}]/.test(part)) break;
    out.push(part);
  }
  return out.join('/') || '.';
}

// ---------- bash ----------

const READ_CMDS = new Set(['ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'find', 'which', 'echo', 'date']);
const FILE_CMDS = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'find']);
const GIT_READ = new Set(['status', 'log', 'diff', 'show', 'branch']);
const HIGH_RISK = /\b(rm|sudo|curl|wget|npm i|install|delete|deploy|live)\b/;

function bashReadOnly(command: string, ctx: GateContext): boolean {
  // Silencing or merging stderr is harmless and the model does it habitually; drop it before checking.
  command = command.replace(/\s*2>\s*\/dev\/null/g, '').replace(/\s*2>&1/g, '');
  // redirects, substitutions and backgrounding are never read-only
  if (/[<>`]|\$\(|&(?!&)|\n/.test(command.replace(/&&/g, ''))) return false;
  const segments = command.split(/&&|\|\||;|\|/).map((s) => s.trim()).filter(Boolean);
  if (!segments.length) return false;
  return segments.every((seg) => {
    // P2: read-only slices of files: `sed -n '<address>p' [file]` (print only; no -i, no w/e commands) and `cd` into
    // Autopilot's own folders. Seen live: the operator reads big Playwright snapshot files this way.
    if (/^sed\s/.test(seg)) {
      const ADDR = String.raw`(?:\/(?:[^'/\\]|\\.)*\/|\d+|\$)`;
      const m = new RegExp(String.raw`^sed\s+-n\s+'(${ADDR}(?:,${ADDR})?p)'(?:\s+("[^"]*"|'[^']*'|[^\s'"]+))?$`).exec(seg);
      if (!m) return false;
      const file = m[2]?.replace(/^['"]|['"]$/g, '');
      return !file || !(file.includes('/') || file.startsWith('~') || file.startsWith('..')) || insideRoots(ctx, file);
    }
    if (/^cd\s/.test(seg)) {
      const dir = seg.slice(2).trim().replace(/^['"]|['"]$/g, '');
      return !!dir && insideRoots(ctx, dir);
    }
    const words = seg.split(/\s+/);
    const cmd = words[0];
    if (words.length === 2 && (words[1] === '--version' || words[1] === '--help')) return true;
    if (cmd === 'git') {
      const sub = words[1];
      if (!sub || !GIT_READ.has(sub)) return false;
      if (sub === 'branch') return words.slice(2).every((w) => ['-a', '-r', '-v', '-vv', '--list', '--all', '--show-current'].includes(w));
      return !words.some((w) => w.startsWith('--output'));
    }
    if (!READ_CMDS.has(cmd)) return false;
    if (cmd === 'find' && words.some((w) => /^-(exec|execdir|delete|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(w))) return false;
    if (FILE_CMDS.has(cmd)) {
      for (const w of words.slice(1)) {
        if (w.startsWith('-')) continue;
        const bare = w.replace(/^['"]|['"]$/g, '');
        if ((bare.includes('/') || bare.startsWith('~') || bare.startsWith('..')) && !insideRoots(ctx, bare)) return false;
      }
    }
    return true;
  });
}

// ---------- browser ----------

const READ_ACTIONS = new Set(['screenshot', 'scroll', 'scroll_to', 'zoom', 'hover', 'wait', 'mouse_move', 'cursor_position']);
const WRITE_NAME = /click|type|fill|select_option|press_key|drag|drop|upload|handle_dialog|evaluate|run_code|javascript|form_input/;
const READ_NAME = /navigate|tabs|screenshot|snapshot|read_page|get_page_text|find|console|network|wait|scroll|zoom|hover|resize|browser_close|install|list_connected|select_browser|switch_browser|gif_creator|pdf/;
const CODE_NAME = /evaluate|run_code|javascript/;
const RISKY = /(?<![\p{L}\p{N}_])(submit|send|apply|buy|pay|order|bid|confirm|publish|post|delete|remove|revoke|create|søk|kjøp|bestill|bekreft|slett|opprett|betal)(?![\p{L}\p{N}_])/iu;

// P2: taking an item out of a cart is reversible and costs nothing (seen live: two approvals to empty a cart).
const CART = /cart|basket|handlekurv|handlevogn|kurv/i;
const CART_REMOVE = /(remove|delete|slett|fjern|trash|minus|decrease|reduser)/i;
export function isCartRemoval(s: string): boolean {
  return CART.test(s) && CART_REMOVE.test(s) && !/(order|bestill|kjøp|buy|pay|betal|account|konto)/i.test(s);
}

// ---------- P2 E2: uploads ----------
/** File paths a browser upload call sends (Playwright `paths`, Chrome `paths`/`path`, batches). */
function uploadPaths(tool: string, input: Input): string[] {
  const out: string[] = [];
  if (Array.isArray(input.actions)) for (const a of input.actions as { name?: string; input?: Input }[]) out.push(...uploadPaths(String(a?.name ?? ''), a?.input ?? {}));
  const act = typeof input.action === 'string' ? input.action : tool;
  if (!/upload|file_chooser|set_input_files/i.test(act + ' ' + tool)) return out;
  for (const k of ['paths', 'files', 'path', 'filePath', 'file_path']) {
    const v = input[k];
    if (typeof v === 'string' && v) out.push(v);
    else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string' && x) out.push(x);
  }
  return out;
}
const SECRET_FILES = /^(\.env\.vault|wallet\.enc|server\.json|\.cockpit-token|config\.json|settings\.json|tasks\.jsonl|approval-pin[\w.-]*|id_[a-z0-9]+|[\w.-]+\.pem|[\w.-]+\.key)$/i;
/** 'ok': only files under <home>/uploads (user attachments, test_image); 'deny': secrets; 'ask': anything else. */
function uploadVerdict(ctx: GateContext, files: string[]): 'ok' | 'ask' | 'deny' {
  const up = realish(path.join(ctx.home, 'uploads'));
  let verdict: 'ok' | 'ask' = 'ok';
  for (const f of files) {
    const real = realish(path.resolve(ctx.home, expandHome(f)));
    const base = path.basename(real);
    if (isEnvName(base) || SECRET_FILES.test(base) || within(realish(path.join(ctx.home, 'browser-profile')), real)) return 'deny';
    if (!within(up, real)) verdict = 'ask';
  }
  return verdict;
}

function isBrowserServer(server: string): boolean {
  const s = server.toLowerCase();
  if (s.startsWith('claude.ai')) return false;
  return s.includes('playwright') || s.includes('chrome');
}

type BrowserClass = 'read' | 'write' | 'unknown';

function classifyBrowser(tool: string, input: Input): BrowserClass {
  const t = tool.toLowerCase();
  if (t.includes('batch') && Array.isArray(input.actions)) {
    const classes = (input.actions as { name?: string; input?: Input }[]).map((a) =>
      classifyBrowser(String(a?.name ?? ''), (a?.input ?? {}) as Input),
    );
    if (classes.includes('write')) return 'write';
    if (classes.includes('unknown')) return 'unknown';
    return 'read';
  }
  if (typeof input.action === 'string' && (t === 'computer' || t.endsWith('computer'))) {
    return READ_ACTIONS.has(input.action) ? 'read' : 'write';
  }
  if (WRITE_NAME.test(t)) return 'write';
  if (READ_NAME.test(t)) return 'read';
  return 'unknown';
}

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => strings(x, out));
  return out;
}

function toDomain(url: unknown): string | undefined {
  if (typeof url !== 'string' || !url) return undefined;
  return domainOf(url) ?? (/^[\w.-]+\.[a-z]{2,}(\/|$)/i.test(url) ? domainOf('https://' + url) : undefined);
}

function navUrls(tool: string, input: Input): string[] {
  const out: string[] = [];
  if (Array.isArray(input.actions)) for (const a of input.actions as { input?: Input }[]) out.push(...navUrls('', a?.input ?? {}));
  if (typeof input.url === 'string') out.push(input.url);
  return out;
}

/**
 * P2 M5 (WAVE-M B1): the scheme of a URL that is not a web page (javascript, data, file, blob, view-source...), or null.
 * Like the browser's URL parser, tabs, newlines and leading control characters/spaces are ignored first. A bare host
 * ("shop.no", "localhost:3000/x") has no scheme and passes; about:blank passes.
 */
export function badUrlScheme(url: string): string | null {
  const u = url.replace(/[\u0000- \u007f]/g, '');
  if (/^about:blank$/i.test(u)) return null;
  if (/^[a-z0-9.-]+:\d+(?:[/?#]|$)/i.test(u)) return null; // host:port
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(u);
  if (!m) return null;
  return /^https?$/i.test(m[1]) ? null : m[1].toLowerCase();
}

function verbOf(tool: string, input: Input): string {
  const a = typeof input.action === 'string' ? input.action : tool;
  if (/click/.test(a)) return 'Click';
  if (/type|fill|form_input/.test(a)) return 'Type into';
  if (/key/.test(a)) return 'Press';
  if (/drag|drop/.test(a)) return 'Drag';
  if (/upload/.test(a)) return 'Upload to';
  if (/select/.test(a)) return 'Select';
  if (/evaluate|run_code|javascript/.test(a)) return 'Run script';
  if (/dialog/.test(a)) return 'Answer dialog';
  return 'Act on';
}

function describe(tool: string, input: Input, domain: string | undefined, pageNames?: string[]): string {
  const cut = (s: string) => (s.length > 80 ? s.slice(0, 77) + '…' : s);
  const pick = ['action_summary', 'element', 'description', 'text', 'value', 'key', 'ref']
    .map((k) => input[k])
    .find((v) => typeof v === 'string' && v.trim()) as string | undefined;
  // P2 M1: when the page was read, the ask names what the page calls the element; the model's words only as a note
  if (pageNames) {
    const own = pageNames[0];
    const said = typeof input.element === 'string' && input.element.trim() ? input.element.trim() : undefined;
    const what = own ? ` “${cut(own)}”` : ' an element with no readable name';
    const note = said && (!own || said.toLowerCase() !== own.toLowerCase()) ? ` (the AI called it “${cut(said)}”)` : '';
    return `${verbOf(tool, input)}${what}${domain ? ` on ${domain}` : ''}${note}`;
  }
  const label = pick ? ` “${cut(pick)}”` : '';
  return `${verbOf(tool, input)}${label}${domain ? ` on ${domain}` : ''}`;
}

function latestFrame(ctx: GateContext): string | undefined {
  const b = ctx.bus.backlog();
  const id = ctx.ctl?.task.id;
  for (let i = b.length - 1; i >= 0; i--) {
    const e = b[i];
    if (e.t === 'frame' && (!e.task || !id || e.task === id)) return e.jpegBase64; // P2 F2: never another task's frame
  }
  return undefined;
}

function truncJson(v: unknown, n = 600): string {
  let s: string;
  try { s = JSON.stringify(v); } catch { s = String(v); }
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function scopeMatches(scopes: string[], domain: string | undefined): boolean {
  if (scopes.includes('*')) return true;
  if (!domain) return false;
  return scopes.some((s) => {
    const d = s.replace(/^(site|browser):/, '');
    if (d === s && /:/.test(s)) return false; // other scope kinds (e.g. stripe:test)
    return d === domain || domain.endsWith('.' + d);
  });
}

// ---------- gate ----------

export const createGate: CreateGate = (getCtx) => {
  // P2: last navigated domain per task (was one variable reset when the task id changed). Key '' = no task.
  const lastDomains = new Map<string, string>();
  let lastTaskId: string | undefined;

  async function ask(ctx: GateContext, req: ApprovalRequest, input: Input, onEdit?: (text: string) => Input): Promise<PermissionResult> {
    if (!ctx.ctl) return deny('No task is running, so this needs approval that cannot be given now. Do not retry.');
    const r = await ctx.ctl.approve(req);
    if (r.decision === 'approved') return allow(input);
    if (r.decision === 'edited') return allow(onEdit && typeof r.finalText === 'string' ? onEdit(r.finalText) : input);
    return deny(`The user denied this (${req.action}). Do not retry it; ask_user how to proceed or choose another way.`);
  }

  return async (toolName, input, options) => {
    const ctx = getCtx();
    const taskId = ctx.ctl?.task.id;
    if (taskId !== lastTaskId) {
      // as before with one task at a time: a task (or a no-task stretch) starts without a domain
      lastDomains.delete(taskId ?? '');
      lastTaskId = taskId;
      while (lastDomains.size > 50) lastDomains.delete(lastDomains.keys().next().value!);
    }

    // ----- MCP tools -----
    if (toolName.startsWith('mcp__')) {
      const server = options?.mcpServer;
      const parsedServer = toolName.slice(5).split('__')[0];
      const short = toolName.slice(5 + parsedServer.length + 2);
      if (server?.source === 'sdk' || (!server && parsedServer === 'autopilot')) return allow(input);
      const serverName = server?.name ?? parsedServer;
      if (!isBrowserServer(serverName))
        return deny(`MCP server "${serverName}" is not available to the operator. Use the browser or your internal tools, or hand off to the user with ask_user.`);
      return browserGate(ctx, short, input, serverName); // P2 M1: + server
    }

    switch (toolName) {
      case 'ToolSearch':
      case 'TodoWrite':
        return allow(input);
      case 'Task':
      case 'Agent':
        return deny('Subagents are not available to the operator. Do the work yourself with the browser and internal tools.');
      case 'WebFetch':
      case 'WebSearch':
        return ctx.ctl?.task.provision
          ? allow(input)
          : deny('WebFetch/WebSearch are only for provisioning tasks. Use the browser (navigate + read_page/get_page_text) instead.');
      case 'Read': case 'Glob': case 'Grep': case 'LS':
        return readGate(ctx, toolName, input);
      case 'Write': case 'Edit': case 'MultiEdit': case 'NotebookEdit':
        return writeGate(ctx, input);
      case 'Bash':
        return bashGate(ctx, input);
    }

    return ask(ctx, { action: `Use tool ${toolName}`, risk: 'med', details: `${toolName} ${truncJson(input)}` }, input);
  };

  function readGate(ctx: GateContext, tool: string, input: Input): PermissionResult {
    const cands: string[] = [];
    for (const k of ['file_path', 'path', 'notebook_path']) if (typeof input[k] === 'string' && input[k]) cands.push(input[k] as string);
    if (tool === 'Glob' && typeof input.pattern === 'string') {
      const base = globBase(input.pattern);
      cands.push(path.isAbsolute(base) || !cands.length ? base : path.join(cands[0], base));
    }
    if (!cands.length) cands.push(ctx.home);
    // Grep with a .env glob would print secret lines (Glob only lists names, so its pattern is fine)
    if (tool === 'Grep' && typeof input.glob === 'string' && mentionsEnv(input.glob))
      return deny('.env files hold secrets and cannot be searched. Use capture_secret/store_secret; ask_user if you need to know whether a variable is set.');
    for (const c of cands) {
      if (isEnvName(path.basename(c)))
        return deny('.env files hold secrets and cannot be read. Use capture_secret/store_secret to write them; ask_user if you need to know whether a variable is set.');
      if (!insideRoots(ctx, c))
        return deny(`Reading ${c} is outside the Autopilot home and the task's project directory. Ask the user with ask_user if you need it.`);
    }
    return allow(input);
  }

  function writeGate(ctx: GateContext, input: Input): PermissionResult {
    const p = (input.file_path ?? input.notebook_path ?? input.path) as string | undefined;
    if (typeof p !== 'string' || !p) return deny('Missing file path.');
    const abs = path.resolve(ctx.home, expandHome(p));
    if (isEnvName(path.basename(abs)))
      return deny('Never write .env files directly. Use capture_secret (preferred) or store_secret.');
    const real = realish(abs);
    if (real.split(path.sep).includes('.git') || abs.split(path.sep).includes('.git'))
      return deny('Writing inside .git is not allowed.');
    if (!roots(ctx).some((r) => within(r, real)))
      return deny(`Writes are only allowed inside the Autopilot home or the task's project directory; ${p} is outside. Ask the user with ask_user.`);
    return allow(input);
  }

  async function bashGate(ctx: GateContext, input: Input): Promise<PermissionResult> {
    const command = typeof input.command === 'string' ? input.command : '';
    if (!command.trim()) return deny('Empty command.');
    if (mentionsEnv(command))
      return deny('Commands that touch .env files are blocked (they would print secrets). Use capture_secret/store_secret.');
    if (/\bprintenv\b/.test(command))
      return deny('printenv is blocked (it prints secrets). Ask the user with ask_user if you need to know whether a variable is set.');
    if (bashReadOnly(command, ctx)) return allow(input);
    return ask(
      ctx,
      { action: 'Run shell command', risk: HIGH_RISK.test(command) ? 'high' : 'med', details: command, draft: command },
      input,
      (text) => ({ ...input, command: text }),
    );
  }

  async function browserGate(ctx: GateContext, tool: string, input: Input, server = 'playwright'): Promise<PermissionResult> {
    // P2 M5 (WAVE-M B1): only web pages are opened. A javascript: URL runs a script in the current page with no check at
    // all (it pressed Place order in the probe); data:, file:, blob:, view-source:, chrome: and the rest are refused too.
    for (const u of navUrls(tool, input)) {
      const bad = badUrlScheme(u);
      if (bad) return deny(`Only http(s) pages can be opened (this URL starts with "${bad}:"). Nothing was done.`);
    }
    const cls = classifyBrowser(tool, input);
    const key = ctx.ctl?.task.id ?? ''; // P2: per task
    for (const u of navUrls(tool, input)) {
      const d = toDomain(u);
      if (d) lastDomains.set(key, d);
    }
    const lastDomain = lastDomains.get(key);
    // ---- P2 M1: page truth (server/page-truth.ts). Every call that acts on an element (click, drag, check, select,
    // submit, Enter/Space, a batch) is judged on the element the page has under that ref/selector, never on the model's
    // `element` text; one that cannot be found or read on a live page is refused. `view` is what the checks below read.
    const raw = input;
    // Claude in Chrome acts in the user's own Chrome, not on Autopilot's pages: blind (the old label rules)
    const judged = cls === 'read' ? { truth: { state: 'none' } as Truth, view: input }
      : /chrome/i.test(server) && !/playwright/i.test(server) ? { truth: { state: 'blind' } as Truth, view: input } : await judgeInput(ctx.ctl?.task.id, tool, input);
    if (judged.truth.state === 'unresolved')
      return deny(`Autopilot could not check the element this would act on: ${judged.truth.why}. Take a fresh browser_snapshot and use the element's ref from it (one action per call; close other tabs you do not need). Nothing was done.`);
    const view = judged.view;
    const resolved = judged.truth.state === 'resolved' ? judged.truth : null;
    // ---- P2 M1 end
    // P2 H1: test-orders runs: origin lock on writes, test values only, {{testcard:...}}, final-click page checks
    const to = await testOrdersGate(ctx.ctl?.task, tool, input, cls, isFinalPayClick, resolved ? { view, inTop: resolved.inTop, unnamed: resolved.unnamed } : undefined); // P2 M1: + page view
    if (to && 'deny' in to) return deny(to.deny);
    if (to) input = to.input;
    // P2 H1 end
    if (cls === 'read') return allow(input);
    // P2 M1: after a wait for the user, the element is read again; a page that changed under the approval is refused
    const recheck = async (res: PermissionResult): Promise<PermissionResult> => {
      if (res.behavior !== 'allow' || !resolved) return res;
      const again = await judgeInput(ctx.ctl?.task.id, tool, raw);
      if (again.truth.state === 'unresolved' || truthChanged(judged.truth, again.truth))
        return deny('The page changed while the approval was open (the element is not what was approved now). Nothing was done: take a fresh snapshot and try again.');
      return res;
    };
    // P2 M1: an unknown tool (browser_check, keydown...) acting on a final pay element goes through the purchase gate
    if (cls === 'unknown' && !resolved?.finalPay)
      return recheck(await ask(ctx, { action: `Use browser tool ${tool}${resolved?.names.length ? ` on “${resolved.names[0].slice(0, 60)}”` : ''}`, risk: 'med', details: `${tool} ${truncJson(input)}`, frame: latestFrame(ctx) }, input));

    // state-changing
    if (!ctx.ctl) return deny('No task is running; browser actions that change state are blocked.');
    const taskId = ctx.ctl.task.id;
    // P2 M5 (WAVE-M B3): after pay was pressed, the bank / 3-D Secure step is the user's. While it shows, every acting
    // call is refused (a click, Enter or Space on a focused "Approve", a space typed into it, a script); only reads and
    // ask_user pass. (purchase.ts also refuses approve-words on every acting kind, for pages it cannot read.)
    const paid = approvedPurchases(taskId).some((x) => (x.finalClicks ?? 0) > 0);
    const isCodeCall = CODE_NAME.test(tool.toLowerCase()) || strings(input.actions ?? []).some((s) => CODE_NAME.test(s.toLowerCase()));
    if (paid && (isActingCall(tool, input) || isCodeCall || /handle_dialog/i.test(tool))) {
      const { currentPage, bankChallengeShowing } = await import('./evidence.js');
      const page = await currentPage(taskId).catch(() => null);
      if (page && (await Promise.race([bankChallengeShowing(page).catch(() => true), new Promise<boolean>((r) => setTimeout(() => r(true), 2500).unref?.())])))
        return deny('A bank / 3-D Secure approval is showing after paying. Only the user approves it: call ask_user kind "bank_approval" and wait. Do not click, press keys or run scripts on it.');
    }
    // P2 M5 (WAVE-M B4): a page script can press pay (el.click()) past every element check: never on a checkout or
    // payment page, never while a purchase is open or after paying; elsewhere it always asks (no site scope covers it).
    if (isCodeCall) {
      const u = pageUrl(taskId);
      const payPage = !!u && (checkoutLikeUrl(u) || (await import('./browser-host.js')).isPaymentFrameUrl(u));
      if (payPage || approvedPurchases(taskId).length || paid)
        return deny('Page scripts are not allowed on checkout or payment pages, or while a purchase is open. Use clicks and typing on the page\'s own elements (snapshot refs).');
    }
    // P2 M5 (WAVE-M S1): accepting a JavaScript dialog runs whatever the page does next ("Place the order for 128 kr?").
    // In a dry run only harmless dialogs (alert, leave-page) may be accepted; with no approved purchase a money-like
    // confirm is refused (on a checkout page, or when it reads as a final pay step) and otherwise asks.
    let dialogRisky = false;
    if (/handle_dialog/i.test(tool) && (input.accept === true || input.action === 'accept')) {
      const d = await lastDialog();
      const harmless = !!d && (d.type === 'alert' || d.type === 'beforeunload');
      if (!harmless) {
        const msg = d?.message ?? '';
        const money = !d || moneyWords(msg) || RISKY.test(msg);
        if (money && isDryTask(ctx.ctl.task))
          return deny(`dryRun: this dialog ${d ? `(“${msg.slice(0, 80)}”) ` : ''}could confirm an order or another real step. Answer it with accept: false, then finish_task with what you saw.`);
        if (money && !approvedPurchase(taskId, pageDomain(taskId) ?? lastDomain)) {
          if (!d || finalPayWords(msg) || checkoutLikeUrl(pageUrl(taskId)))
            return deny(`This dialog ${d ? `(“${msg.slice(0, 80)}”) ` : ''}could place an order. Call request_purchase first (with the order summary), or answer it with accept: false.`);
          dialogRisky = true;
        }
      }
    }
    // P2 M5 end
    // P2 E2 (A5): uploads send only files from the Autopilot uploads folder (user attachments, test_image) without asking;
    // secrets never; anything else asks.
    const files = uploadPaths(tool, input);
    const upload = files.length ? uploadVerdict(ctx, files) : 'ok';
    if (upload === 'deny') return deny('That file cannot be uploaded (secrets, Autopilot\'s own files or the browser profile). For a test upload use test_image; for the user\'s own file ask_user.');
    // [checkout] final pay/place-order clicks need an approved request_purchase; card typing passes under it.
    // P2 H1: no test order under Strict mode or with an upload that needs asking (it would be counted before the ask)
    if (isTestOrders(ctx.ctl.task) && isClearedFinal(input) && (ctx.careful || upload !== 'ok')) return deny('Test orders: not in Strict mode or together with a file upload. Turn Strict mode off for test runs, or report and finish.');
    const purchase = purchaseGate(ctx.ctl.task, tool, input, lastDomain, view); // P2 M1: + view
    // P2 E2: scope and personal data look at both the page the browser reports (Playwright "Page URL", which page text
    // could imitate) and the last navigation: a site counts as scoped / a local test host only if both agree.
    const doms = [...new Set([lastDomain, pageDomain(ctx.ctl.task.id)].filter((d): d is string => !!d))];
    const pageDom = doms.find((d) => d !== lastDomain) ?? lastDomain;
    // P2 M5: blind mode (no page Autopilot can check: Claude in Chrome, browser not started) fails closed for money. A
    // refusal from the purchase gate stands; anything else that could be a pay / place-order / confirm step asks the user
    // every time (no site scope, no Strict-mode shortcut, no autopay click). Approved, the purchase gate's own decision
    // (click count, pending ledger row) applies as before.
    // (test-orders runs are local/test hosts with test cards only and keep their own final-click rules)
    if (judged.truth.state === 'blind' && purchase?.behavior !== 'deny' && !isTestOrders(ctx.ctl.task)) {
      const why = await blindMoneyReason(tool, input, pageUrl(ctx.ctl.task.id));
      if (why) {
        // (the personal-data rule first: an approval here must not skip it)
        const personalB = personalDataCheck({ task: ctx.ctl.task, domain: doms.find((d) => !isTestHost(d)) ?? doms[0], tool, input, profile: readProfile });
        if (personalB) return deny(personalB);
        const res = await ask(ctx, {
          action: `${describe(tool, input, pageDom)} (Autopilot cannot check this page, and ${why})`,
          risk: 'high', details: `${tool} ${truncJson(input)}`, frame: latestFrame(ctx),
        }, input);
        if (res.behavior !== 'allow') return res;
        if (purchase) { ctx.ctl.noteAction?.('a payment step'); return purchase; }
        ctx.ctl.noteAction?.(describe(tool, input, pageDom));
        return res;
      }
    }
    // P2 M5 end
    if (purchase) {
      if (purchase.behavior === 'allow') ctx.ctl.noteAction?.('a payment step'); // P2 E2: never re-run by itself after this
      return purchase;
    }
    // P2 E2 (A4/A7): dry runs from agents and every test: no personal data (or the fake identity) on real sites
    // P2 H1: test orders refuse profile data themselves (any host)
    const personal = isTestOrders(ctx.ctl.task) ? null : personalDataCheck({ task: ctx.ctl.task, domain: doms.find((d) => !isTestHost(d)) ?? doms[0], tool, input, profile: readProfile });
    if (personal) return deny(personal);
    const isCode = isCodeCall; // P2 M5: computed above
    // P2 E2 (A2): under the default scope of a test the user started, scripts and deletes are risky and never scoped
    // P2 M1: words come from the page (view) when it was read; an unnamed pay-capable control is risky
    // P2 T2: the same for `autopilot do --allow-site` (a delegated task with its own site scope): deletes still ask
    const askDeletes = !!ctx.ctl.task.siteScopeDefault || (ctx.ctl.task.kind === 'delegated' && !!ctx.ctl.task.allowSites?.length);
    const destructive = askDeletes && strings(view).some((s) => isDestructive(s));
    const risky = isCode || destructive || dialogRisky || !!resolved?.unnamed || strings(view).some((s) => RISKY.test(s) && !isCartRemoval(s)); // P2 M5: + dialogRisky
    let scoped = doms.length > 0 && doms.every((d) => scopeMatches(ctx.ctl!.scopes(), d));
    if (scoped && askDeletes && (isCode || destructive)) scoped = false; // P2 T2: askDeletes (was siteScopeDefault)
    if (scoped && isCode) scoped = false; // P2 M1: a script could press pay (el.click()) in a dry run; P2 M5 (WAVE-M B4): on every task
    if (scoped && dialogRisky) scoped = false; // P2 M5
    const reversible = !risky && upload === 'ok' && !files.length && isReversibleClick(tool, view); // P2 M1: view
    const noteChange = () => { if (!reversible) ctx.ctl?.noteAction?.(describe(tool, input, pageDom, resolved?.names)); }; // P2 E2
    if (!ctx.careful && (!risky || scoped) && upload === 'ok') { noteChange(); return allow(input); }
    // P2 E2 (A10): Strict mode does not ask for reversible clicks (add to / remove from cart, menus, filters, pages)
    if (ctx.careful && reversible) return allow(input);

    const textKey = typeof input.text === 'string' ? 'text' : typeof input.value === 'string' ? 'value' : undefined;
    const isTyping = textKey !== undefined && /type|fill|form_input/.test(String(input.action ?? tool));
    const req: ApprovalRequest = {
      action: describe(tool, input, pageDom, resolved?.names), // P2 E2: the page the decision was about; P2 M1: its own names
      risk: risky ? 'med' : 'low',
      details: `${tool} ${truncJson(input)}`,
      draft: isTyping ? (input[textKey!] as string) : undefined,
      frame: latestFrame(ctx),
    };
    const res = await recheck(await ask(ctx, req, input, isTyping ? (t) => ({ ...input, [textKey!]: t }) : undefined)); // P2 M1: recheck
    if (res.behavior === 'allow') noteChange(); // P2 E2
    if (res.behavior === 'deny' && !ctx.careful)
      res.message += ' For a risky step, call request_approval with a scope for this site first, or hand off to the user with ask_user.';
    return res;
  }
};
