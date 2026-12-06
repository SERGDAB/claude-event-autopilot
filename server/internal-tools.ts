// The operator's internal tools: an in-process MCP server named `autopilot` (tools appear as mcp__autopilot__<name>).
// Every tool mutates state through the running task's TaskControl or the bus and returns short text.
import fs from 'node:fs';
import { paymentHandoffStarted } from './wallet.js'; // [checkout]
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { Card, UIEvent } from '../contracts/events.js';
import type { BrowserGuard, Bus, Redactor, TaskControl } from './types.js';
import type { FrameStream } from './frames.js';
import { paths } from './config.js';
import { captureSecret, storeSecret } from './secrets.js';
import { generatePassword, vaultList, vaultSet } from './vault.js';
import { purchaseTools, recordIfOrdered } from './purchase.js'; // [checkout]
import { checkIdentity, identityArg, identityField, mailboxTools } from './mailbox.js'; // [mailbox]; P2 T1: identities
import { downloadTools } from './downloads.js'; // P2 T1: downloads_list, download_read, page_pdf_text
import { collectHooks, finishVeto } from './hooks.js'; // P2: builder tools (server/plugins.ts); P2 E3: finishVeto
import { logError } from './log.js'; // P2 C1: structured log
import { makeTestImage, savePlaybook } from './autonomy.js'; // P2 E2
import { appendLeanStep, readLeanSteps } from './suites/lean-steps.js'; // P2 H3; P2 I1: readLeanSteps
import { finishGate, ledgerFromGoal, progressLine, refsOf, type GateState } from './suites/ledger.js'; // P2 I1

export const INTERNAL_SERVER = 'autopilot';
export const INTERNAL_PREFIX = `mcp__${INTERNAL_SERVER}__`;

export type StepResult = 'pass' | 'fail' | 'handoff' | 'skipped';
export type ReportStep = { text: string; result: StepResult; note?: string; frame?: string };
type Verdict = 'pass' | 'partial' | 'blocked';

export interface InternalToolsDeps {
  bus: Bus;
  redactor: Redactor;
  frames: FrameStream;
  /** The running task's control (the operator passes its wrapped one), or null with no task. */
  getCtl: () => TaskControl | null;
  /** [checkout] The current page domain (operator's view), for request_purchase. */
  getDomain?: () => string | undefined;
  /** P2 B2: the operator's BrowserGuard, for builder tools that act in the browser (flow replay). */
  guard?: BrowserGuard;
}

export interface InternalTools {
  server: McpSdkServerConfigWithInstance;
  /** Reset per-task state (plan, report steps). Call at task start. */
  resetTask(): void;
  /** Report steps recorded so far for the running task. */
  reportSteps(): ReportStep[];
}

const text = (s: string, isError = false) => ({ content: [{ type: 'text' as const, text: s }], ...(isError ? { isError: true } : {}) });

// P2: tasks whose finish_task was already bounced once for totals that don't add up.
const totalsWarned = new Set<string>();
// P2 I1: the ledger of a lean task (parsed from its goal once) and its finish-gate state, per task id
const ledgers = new Map<string, ReturnType<typeof ledgerFromGoal> | null>();
const gateStates = new Map<string, GateState>();
function ledgerOf(t: { id: string; goal: string }) {
  if (!ledgers.has(t.id)) { if (ledgers.size > 50) ledgers.clear(); ledgers.set(t.id, ledgerFromGoal(t.goal) ?? null); }
  return ledgers.get(t.id) ?? undefined;
}
const FEE_KEYS = /fee|discount|tax|vat|mva|coupon|surcharge|deposit/i;

/** Objects in a result with price (+ qty) + shipping that don't sum to their total, e.g. "kortkongen: 69 + 39 = 108, not 128". */
export function totalSlips(data: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 4 || !data || typeof data !== 'object') return out;
  if (Array.isArray(data)) { for (const x of data) totalSlips(x, out, depth + 1); return out; }
  const o = data as Record<string, unknown>;
  const num = (k: string) => (typeof o[k] === 'number' && Number.isFinite(o[k] as number) ? (o[k] as number) : undefined);
  const price = num('item_price') ?? num('price');
  const shipping = num('shipping');
  const totalKey = ['total', 'would_be_total', 'total_incl_shipping'].find((k) => num(k) !== undefined);
  const qty = num('qty') ?? num('quantity') ?? 1;
  if (price !== undefined && shipping !== undefined && totalKey && !Object.keys(o).some((k) => FEE_KEYS.test(k))) {
    const expect = Math.round((price * qty + shipping) * 100) / 100;
    if (Math.abs(expect - (num(totalKey) as number)) > 0.5) {
      const who = typeof o.shop === 'string' ? `${o.shop}: ` : '';
      out.push(`${who}${price}${qty !== 1 ? ` × ${qty}` : ''} + ${shipping} = ${expect}, not ${totalKey} ${num(totalKey)}`);
    }
  }
  for (const v of Object.values(o)) if (v && typeof v === 'object') totalSlips(v, out, depth + 1);
  return out;
}
const NO_TASK = 'No task is running, so this tool does nothing now. Reply in chat instead.';

/** Verdict: all pass/skipped -> pass; nothing passed and something failed or stayed blocked -> blocked; else partial.
 *  A handoff counts as resolved when a later step passed (the flow continued after the user did their part). */
export function computeVerdict(steps: ReportStep[]): Verdict {
  const effective = steps.map((s, i) => {
    if (s.result !== 'handoff') return s.result;
    return steps.slice(i + 1).some((l) => l.result === 'pass') ? 'pass' : 'blocked';
  });
  const counted = effective.filter((r) => r !== 'skipped');
  if (counted.length === 0) return steps.length ? 'pass' : 'partial';
  if (counted.every((r) => r === 'pass')) return 'pass';
  if (counted.every((r) => r === 'fail' || r === 'blocked')) return 'blocked';
  return 'partial';
}

function reportMarkdown(taskId: string, goal: string, verdict: Verdict, steps: ReportStep[], summary: string): string {
  const cell = (s: string | undefined) => (s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const lines = [
    `# Scenario report ${taskId}`,
    '',
    `**Scenario:** ${cell(goal)}`,
    '',
    `**Verdict:** ${verdict}`,
    '',
    `**Summary:** ${cell(summary)}`,
    '',
    '| # | Step | Result | Note |',
    '|---|---|---|---|',
    ...steps.map((s, i) => `| ${i + 1} | ${cell(s.text)} | ${s.result} | ${cell(s.note)} |`),
    '',
  ];
  return lines.join('\n');
}

export function createInternalTools(deps: InternalToolsDeps): InternalTools {
  const { bus, redactor, frames, getCtl } = deps;
  let steps: ReportStep[] = [];
  let cardSeq = 0;
  const status = (state: 'thinking' | 'working' | 'needs_you') => bus.emit({ t: 'status', state });

  const cardSchema = z.object({
    id: z.string().optional().describe('Optional; generated if omitted'),
    title: z.string(),
    subtitle: z.string().optional(),
    price: z.string().optional().describe('Display price with currency, e.g. "149 kr"'),
    url: z.string().optional(),
    imageUrl: z.string().optional(),
    score: z.number().min(0).max(100).optional().describe('Fit score 0-100'),
    badges: z.array(z.string()).optional(),
    actions: z.array(z.object({ label: z.string(), prompt: z.string().describe('Chat text sent to you when the user clicks') })).optional(),
  });

  const tools = [
    tool('set_plan',
      'Show the task plan on the user\'s board. Call it first in every task with 3-7 short steps. In scenario tests, mark steps that need the user (passwords, captchas, verification, terms, payment) with "(you)" in the text. Returns step ids s1..sN; the first step starts active.',
      { title: z.string().describe('Short plan title'), steps: z.array(z.string()).min(1).describe('Step texts in order') },
      async ({ title, steps: texts }) => {
        const plan = texts.map((t, i) => ({ id: `s${i + 1}`, text: t, state: (i === 0 ? 'active' : 'pending') as 'active' | 'pending' }));
        bus.emit({ t: 'plan', title, steps: plan });
        return text(`Plan set. Step ids: ${plan.map((p) => p.id).join(', ')}. Use update_step(id, state) as you go.`);
      }),

    tool('update_step',
      'Update one plan step on the board: active when you start it, done when finished, blocked if it cannot proceed.',
      { id: z.string().describe('Step id from set_plan, e.g. s2'), state: z.enum(['pending', 'active', 'done', 'blocked']), note: z.string().optional().describe('Short note shown under the step') },
      async ({ id, state, note }) => {
        bus.emit(note ? { t: 'step', id, state, note } : { t: 'step', id, state });
        return text(`Step ${id} is ${state}.`);
      }),

    tool('set_rung',
      'Show which rung of the ladder you are using for a site: 1 explore the site, 2 follow a playbook, 3 API or CLI, 4 a saved named action.',
      { domain: z.string().describe('Site domain, e.g. example.com'), rung: z.number().int().min(1).max(4) },
      async ({ domain, rung }) => {
        bus.emit({ t: 'rung', domain, rung: rung as 1 | 2 | 3 | 4 });
        return text(`Rung ${rung} for ${domain}.`);
      }),

    tool('show_cards',
      'Show result cards (search results, comparisons) on the board, best first. Include price, url, a 0-100 score and badges when known; actions are buttons that send their prompt back to you.',
      { title: z.string(), items: z.array(cardSchema).min(1) },
      async ({ title, items }) => {
        const cards: Card[] = items.map((c) => ({ ...c, id: c.id ?? `card${++cardSeq}` }));
        bus.emit({ t: 'cards', id: `cards-${randomUUID().slice(0, 8)}`, title, items: cards });
        return text(`Showed ${cards.length} card(s).`);
      }),

    tool('ask_user',
      'Ask the user a question and WAIT for the answer (blocks; may take minutes). Use for missing facts and choices. Use kind "handoff" when the user must do something themselves in the browser (password, captcha, verification code, terms); say exactly what and where, and they answer "Done" when finished. ' +
      'Kind "payment": the user types their card (or just the CVC) in the Autopilot browser window and presses Pay, then answers Done; never ask for card details in chat. ' +
      'Kind "bank_approval": the shop shows 3-D Secure/BankID; the user approves in their bank app; after the answer, wait and re-check the page (screenshot) until it moves on. ' +
      'Kind "setup": use when buying and the profile has no real name/mobile or no card is saved (the task prompt says "setup needed"); the user fills a one-time form in the cockpit (name, mobile, card, autopay limits). Ask it before shopping; never ask for these in chat.',
      {
        question: z.string(),
        options: z.array(z.string()).optional().describe('Suggested answers shown as buttons'),
        kind: z.enum(['question', 'handoff', 'payment', 'bank_approval', 'setup']).optional(), // [checkout] payment, bank_approval, setup
      },
      async ({ question, options, kind }) => {
        const ctl = getCtl();
        if (!ctl) return text(NO_TASK, true);
        // P2 F2: a parallel (shared-lane, headless) task has no window for the user and never pays
        const par = ctl.task as { lane?: string; isolated?: boolean };
        if (par.lane === 'shared' && par.isolated && (kind === 'payment' || kind === 'bank_approval' || kind === 'handoff' || kind === 'setup'))
          return text(`This task runs in parallel with others in a headless browser: nobody can act in it (${kind}) and it never pays. Record what the page asks for and finish_task (or report_step "handoff").`, true);
        status('needs_you');
        if (kind === 'payment') paymentHandoffStarted(); // [checkout] user types a card: hide screenshots, sweep files
        try {
          const answer = await ctl.ask({ question, kind, options });
          return text(`User answered: ${answer}`);
        } catch (e) {
          return text(`No answer: ${(e as Error).message}`, true);
        } finally {
          status('working');
        }
      }),

    tool('request_approval',
      'Ask the user to approve a gated action and WAIT (blocks until they click). Required before sending messages or emails, submitting forms, creating/changing/deleting anything in an account, creating API keys, anything that costs money, and state-changing shell commands. Put the exact text to be sent in `draft`. `scope` lists what the approval covers for ~10 minutes (e.g. "service:stripe", "mode:test"). Returns JSON {decision: approved|edited|denied, finalText}. If edited, use finalText instead of your draft. If denied, do not do it.',
      {
        action: z.string().describe('What you will do, in one line'),
        risk: z.enum(['low', 'med', 'high']),
        details: z.string().describe('Specifics: site, items, totals, recipients'),
        draft: z.string().optional().describe('Exact text to be sent or submitted'),
        scope: z.array(z.string()).optional(),
      },
      async ({ action, risk, details, draft, scope }) => {
        const ctl = getCtl();
        if (!ctl) return text(NO_TASK, true);
        status('needs_you');
        try {
          const res = await ctl.approve({ action, risk, details, draft, scope, frame: frames.latest() });
          return text(JSON.stringify({ decision: res.decision, finalText: res.finalText ?? null }) +
            (res.decision === 'denied' ? ' The user denied this. Do not do it; adjust the plan or ask.' : ''));
        } catch (e) {
          return text(`Approval failed: ${(e as Error).message}`, true);
        } finally {
          status('working');
        }
      }),

    tool('capture_secret',
      'Preferred way to get a secret (API key, token). The SERVER runs `command` after the user approves, checks its output starts with expect_prefix, and appends NAME=value to `target` (the project\'s .env.local). You only get back "stored NAME (prefix••••last4)"; the value never enters your context.',
      {
        name: z.string().describe('Env var name, e.g. STRIPE_SECRET_KEY'),
        command: z.string().describe('Shell command that prints the secret to stdout'),
        target: z.string().describe('Env file, normally <projectDir>/.env.local'),
        expect_prefix: z.string().describe('Expected start of the value, e.g. sk_test_'),
      },
      async ({ name, command, target, expect_prefix }) => {
        const ctl = getCtl();
        if (!ctl) return text(NO_TASK, true);
        const scoped = ctl.scopes().some((s) => s === 'capture_secret' || s.startsWith('capture_secret:') || s.startsWith('service:'));
        if (!scoped) {
          status('needs_you');
          let res;
          try {
            res = await ctl.approve({
              action: `Run ${command} and store ${name}`,
              risk: 'med',
              details: `The server will run \`${command}\`, check the output starts with "${expect_prefix}", and append ${name}=… to ${target}. The value is never shown to the model.`,
              frame: frames.latest(),
            });
          } finally {
            status('working');
          }
          if (res.decision === 'denied') return text(`The user denied running the command. ${name} was not captured.`);
        }
        try {
          const r = await captureSecret({ name, command, target, expectPrefix: expect_prefix },
            { projectDir: ctl.task.projectDir, redactor, signal: ctl.signal });
          return text(r.message, !r.ok);
        } catch (e) {
          return text(`capture_secret failed: ${redactor.redact((e as Error).message)}`, true);
        }
      }),

    tool('store_secret',
      'Store a secret value you had to read off a page (test keys only) as NAME=value in `target` (the project\'s .env.local). Prefer capture_secret. Never repeat the value anywhere else.',
      { name: z.string(), value: z.string(), target: z.string() },
      async ({ name, value, target }) => {
        redactor.add(value); // mask it everywhere from now on
        const ctl = getCtl();
        try {
          const r = await storeSecret({ name, value, target }, { projectDir: ctl?.task.projectDir, redactor });
          return text(r.message, !r.ok);
        } catch (e) {
          return text(`store_secret failed: ${redactor.redact((e as Error).message)}`, true);
        }
      }),

    tool('vault_list',
      'List the logins stored in the vault (site and field names only, never values). To type one, put {{vault:<site>/<field>}} as the text of a browser type/fill call, e.g. {{vault:github.com/password}}. {{vault:<site>/totp}} types the current 2FA code. Placeholders work only on that site.',
      { site: z.string().optional() },
      async ({ site }) => {
        const l = vaultList(site);
        if (!l.length) return text(site ? `Nothing stored for ${site}.` : 'The vault is empty.');
        const by = new Map<string, string[]>();
        for (const e of l) by.set(e.site, [...(by.get(e.site) ?? []), e.field]);
        return text([...by].map(([s, f]) => `${s}: ${f.join(', ')}`).join('\n'));
      }),

    tool('vault_new_password',
      'Create a strong password for a new account and store it in the vault (you never see it). Returns the placeholder to type, e.g. into the sign-up form password and confirm fields. Also store the username/email you use with vault_store_username. ' +
      'A second account on the same site: pass as (e.g. "buyer"); it is stored as buyer_password.', // P2 T1
      { site: z.string().describe('the site domain, e.g. nordic-mugs.localhost'), field: z.string().default('password'), as: identityArg }, // P2 T1: + as
      async ({ site, field, as }) => {
        let id: string | undefined;
        try { id = checkIdentity(as); } catch (e) { return text((e as Error).message, true); } // P2 T1
        const f = identityField(field, id);
        const pw = generatePassword();
        redactor.add(pw);
        vaultSet(site, f, pw);
        return text(`Stored a new ${f} for ${site}${id ? ` (identity ${id})` : ''}. Type it with {{vault:${site.toLowerCase()}/${f.toLowerCase()}}}.`);
      }),

    tool('vault_store_username',
      'Remember the username or email used for a site (not secret, but kept with its password). With as (e.g. "buyer") it is that identity\'s: buyer_username.', // P2 T1
      { site: z.string(), username: z.string(), as: identityArg }, // P2 T1: + as
      async ({ site, username, as }) => {
        let id: string | undefined;
        try { id = checkIdentity(as); } catch (e) { return text((e as Error).message, true); } // P2 T1
        const f = identityField('username', id);
        vaultSet(site, f, username);
        return text(id ? `Saved username for ${site} (identity ${id}): {{vault:${site.toLowerCase()}/${f}}}` : `Saved username for ${site}: {{vault:${site.toLowerCase()}/username}}`);
      }),

    tool('report_step',
      'Scenario tests only: record the result of one scenario step for the test report (call it for EVERY step, in order). The current screenshot is attached automatically. Use handoff when the user had to do the step, skipped when it was not needed.',
      { text: z.string().describe('The step, e.g. "Add three cards to the cart"'), result: z.enum(['pass', 'fail', 'handoff', 'skipped']), note: z.string().optional(),
        section: z.string().max(60).optional().describe('Lean test runs: the id of the section this step belongs to'), // P2 H3
        statement: z.string().max(80).optional().describe('Ledger runs: the statement or probe id(s) this step checked, e.g. "5.2" or "5.2,5.2a"') }, // P2 I1
      async ({ text: t, result, note, section, statement }) => {
        // P2 H3: a lean test run names the section; the step is also written down at once (a cancelled session keeps it)
        const lt = getCtl()?.task;
        const known = (lt?.params as { leanSections?: unknown } | undefined)?.leanSections;
        const sec = section && lt?.diet === 'lean' ? section.trim().toLowerCase() : undefined;
        if (sec && Array.isArray(known) && !known.includes(sec)) return text(`Unknown section "${section}". Use one of: ${known.join(', ')}. Nothing was recorded; call report_step again.`, true);
        // P2 H4 (Should 3): in a lean session every step names its section (a guess would blame the wrong flow)
        const prefixed = /^\s*\[([a-z0-9][a-z0-9-]{0,39})\]/i.exec(t)?.[1]?.toLowerCase();
        if (!sec && lt?.diet === 'lean' && Array.isArray(known) && known.length > 1 && !(prefixed && known.includes(prefixed)))
          return text(`This run tests several sections: give the step its section (section: one of ${known.join(', ')}). Nothing was recorded; call report_step again with section.`, true);
        // ---- P2 I1: a ledger run names the statement/probe ids it checked (unknown ids are refused, like sections)
        const led = lt?.diet === 'lean' ? ledgerOf(lt) : undefined;
        let refs: string[] | undefined;
        if (led) {
          const r = refsOf(statement, t, new Set(led.items.map((i) => i.id)));
          if (r.unknown.length) return text(`Unknown statement id(s) ${r.unknown.join(', ')}. Use the [n.m] / [n.ma] numbers of the task's ledger. Nothing was recorded; call report_step again.`, true);
          refs = r.ids;
        }
        // ---- end P2 I1
        if (sec && !/^\s*\[[a-z][a-z0-9-]*\]/i.test(t)) t = `[${sec}] ${t}`; // P2 I1: a leading [5.2] is not a section prefix
        const s: ReportStep = { text: t, result };
        if (note) s.note = note;
        if (lt?.diet === 'lean') appendLeanStep(lt.id, { ts: Date.now(), ...(sec ? { section: sec } : {}), text: redactor.redact(t), result, ...(note ? { note: redactor.redact(note) } : {}), ...(refs?.length ? { statements: refs } : {}) }); // P2 H3; P2 I1: statements
        const f = frames.latest();
        if (f) s.frame = f;
        steps.push(s);
        if (led && lt) return text(`Recorded step ${steps.length}: ${result}.${refs?.length ? '' : ' (No statement id: the ledger did not count it.)'} ${progressLine(led, readLeanSteps(lt.id) ?? [])}`); // P2 I1
        return text(`Recorded step ${steps.length}: ${result}.`);
      }),

    tool('finish_task',
      'END EVERY TASK WITH THIS. `summary` is one or two plain sentences for the user and for Claude Code; `data` is a small structured result (e.g. {title: "..."}) and must never contain secrets. In scenario tests this also publishes the test report from your report_step calls.',
      { summary: z.string(), data: z.unknown().optional().describe('Small JSON result, no secrets') },
      async ({ summary, data }) => {
        const ctl = getCtl();
        if (!ctl) return text(NO_TASK, true);
        const task = ctl.task;
        // P2 E3: strict replay may forbid finishing (the known flow was not replayed): the task fails instead
        const veto = finishVeto(task.id);
        if (veto) { ctl.fail(veto); return text(veto, true); }
        // P2 I1: a ledger run does not finish while items are untested and time is left (bounded: server/suites/ledger.ts)
        const led = task.diet === 'lean' ? ledgerOf(task) : undefined;
        if (led) {
          const capMs = task.timeoutMs ?? 15 * 60_000;
          const st = gateStates.get(task.id) ?? { refusals: 0, coveredAtLast: 0 };
          gateStates.set(task.id, st);
          const refusal = finishGate(led, readLeanSteps(task.id) ?? [], { msLeft: (task.startedAt ?? Date.now()) + capMs - Date.now(), capMs, state: st });
          if (refusal) return text(refusal, true);
        }
        // P2: catch arithmetic slips in shopping results (seen live: total 128 reported for 69 + 39). Once per task, so a
        // shop with fees or discounts the check doesn't know about can't trap the operator.
        const slips = totalSlips(data);
        if (slips.length && !totalsWarned.has(task.id)) {
          totalsWarned.add(task.id);
          return text(`finish_task not accepted yet: ${slips.join('; ')}. Re-read the prices on the page and fix the numbers (if there are fees or discounts, include them as fields), then call finish_task again.`, true);
        }
        if (task.kind === 'scenario') {
          const verdict = computeVerdict(steps);
          bus.emit({ t: 'report', taskId: task.id, verdict, steps: steps.slice() } satisfies UIEvent);
          let file: string | undefined;
          try {
            fs.mkdirSync(paths.runs, { recursive: true });
            const ts = new Date().toISOString().replace(/[:.]/g, '-');
            const md = redactor.redact(reportMarkdown(task.id, task.goal, verdict, steps, summary));
            file = path.join(paths.runs, `${ts}-${task.id}.report.md`);
            fs.writeFileSync(file, md);
          } catch (e) {
            logError('internal-tools', 'could not write report', e);
          }
          // P2: Claude Code gets the report itself (no screenshots), not just a file on disk.
          const report = { verdict, steps: steps.map((st) => ({ text: st.text, result: st.result, ...(st.note ? { note: st.note } : {}) })), ...(file ? { file } : {}) };
          data = data && typeof data === 'object' && !Array.isArray(data) ? { ...(data as Record<string, unknown>), report } : { result: data, report };
        }
        try { recordIfOrdered(task.id, data); } catch (e) { logError('internal-tools', 'spend ledger', e); } // [checkout]
        ctl.finish(redactor.redact(summary), redactor.redactValue(data));
        return text('Task finished. Do not call more tools; at most add a one-line wrap-up.');
      }),

    tool('notify',
      'Show a short toast to the user (progress worth noticing, warnings, errors).',
      { level: z.enum(['info', 'warn', 'error']), text: z.string() },
      async ({ level, text: t }) => {
        bus.emit({ t: 'toast', level, text: t });
        return text('Shown.');
      }),

    // P2 E2 (A6): playbooks through a tool (Write/Edit of a playbook that mentions a vault placeholder is refused by the
    // vault guard: that is why 6 runs lost their playbook update)
    tool('playbook_save',
      'Save what you learned about a site as playbooks/<domain>.md (the whole file: read the old one first and merge). Use this, not Write/Edit. ' +
      'Short notes: what worked, quirks, guest checkout yes/no, required fields, delivery options, payment provider. Vault placeholders such as {{vault:<site>/username}} may be mentioned; never values, card details or personal data.',
      { domain: z.string().describe('The site domain, e.g. "elkjop.no"'), markdown: z.string().describe('The full playbook in Markdown') },
      async ({ domain, markdown }) => {
        const ctl = getCtl();
        if (!ctl) return text(NO_TASK, true);
        const r = savePlaybook({ domain, markdown, visited: [...ctl.task.domains, ...(deps.getDomain?.() ? [deps.getDomain()!] : [])], redactor });
        if (r.ok) bus.emit({ t: 'playbook', domain: domain.trim().toLowerCase().replace(/^www\./, ''), isNew: !!r.isNew });
        return text(r.text, !r.ok);
      }),

    // P2 E2 (A5): an original placeholder image for upload steps in tests
    tool('test_image',
      'Scenario tests and suites only: make an original placeholder PNG (drawn by Autopilot, no real photo) to upload when a form under test needs an image. Returns its path; upload that file. Do not ask the user for a test photo. Not for real tasks where the user wants their own picture.',
      { label: z.string().max(8).optional().describe('Up to 8 letters drawn on the image, e.g. "TEST"') },
      async ({ label }) => {
        const ctl = getCtl();
        if (!ctl) return text(NO_TASK, true);
        const r = makeTestImage(ctl.task.id, label);
        return text(r.text, !r.ok);
      }),

    // [checkout] request_purchase (server/purchase.ts)
    ...purchaseTools({ bus, getCtl, latestFrame: () => frames.latest(), getDomain: () => deps.getDomain?.() }),
    ...mailboxTools({ redactor, getCtl }), // [mailbox] inbox_create, inbox_wait, inbox_list, inbox_save_receipt; P2 T1: inbox_attachment
    ...downloadTools({ redactor, getCtl }), // P2 T1: downloads_list, download_read, page_pdf_text
    // P2: tools from registered hooks (each is the result of the SDK's tool()); deps are these internal-tool deps.
    ...collectHooks<ReturnType<typeof tool>>('internalTools', deps),
  ];

  const server = createSdkMcpServer({ name: INTERNAL_SERVER, version: '0.1.0', alwaysLoad: true, tools });

  return {
    server,
    resetTask() { steps = []; },
    reportSteps: () => steps.slice(),
  };
}
