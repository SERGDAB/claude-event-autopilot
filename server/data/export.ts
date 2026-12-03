// C2 (M4): `autopilot data export --format jsonl` — trajectories as chat transcripts with tool calls, for prompt
// optimization and fine-tuning (docs/DATA.md). One JSON object per line, Anthropic Messages or OpenAI chat format.
// Only what the record holds (placeholders, scrubbed excerpts); every line passes the fail-closed secret check again.
import type { TrajStep, TrajectoryRecord } from '../../contracts/trajectory.js';
import { secretIn } from './store.js';
import type { SecretSet } from './scrub.js';

type Rec = TrajectoryRecord & { _incomplete?: boolean };

export type ExportOptions = {
  format: 'anthropic' | 'openai';
  /** Only successful runs without a 👎 (default true). Otherwise failures are included, labelled "negative". */
  okOnly?: boolean;
  includeEval?: boolean;
  since?: string;
  set: SecretSet;
};

export const SYSTEM = [
  'You are a browser agent. You act on web pages through the tools below, one action at a time.',
  'Targets are accessible role + name from the page snapshot. Values are placeholders, never literals:',
  '{{profile.<key>}} (user profile), {{vault:<site>/<field>}} (login vault), {{card:<label>/<field>}} (wallet, only after an approved purchase),',
  '{{task.<param>}} (from the goal), {{inbox.address}}. Stop before paying unless a purchase was approved; hand off bot checks to the user.',
].join(' ');

// no "required" lists: steps inside a payment window or without a locator legitimately lack role/name
const T = (name: string, description: string, props: Record<string, unknown>, _required: string[] = []) => ({ name, description, props, required: [] as string[] });
const TOOLS = [
  T('navigate', 'Open a URL.', { url: { type: 'string' } }, ['url']),
  T('click', 'Click an element.', { role: { type: 'string' }, name: { type: 'string' } }, ['role', 'name']),
  T('type', 'Type a placeholder value into a field.', { role: { type: 'string' }, name: { type: 'string' }, value: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] } }, ['value']),
  T('select', 'Select option(s).', { role: { type: 'string' }, name: { type: 'string' }, value: { type: 'array', items: { type: 'string' } } }, ['value']),
  T('press', 'Press a key.', { key: { type: 'string' } }, ['key']),
  T('scroll', 'Scroll the page.', {}),
  T('wait', 'Wait for the page.', {}),
  T('snapshot', 'Read the page (accessibility snapshot).', {}),
  T('extract', 'Read data from the page.', {}),
  T('read_product', 'Read product name, price and stock from structured data.', {}),
  T('request_purchase', 'Ask the user to approve a purchase (PIN).', {}),
  T('ask_user', 'Ask the user a question.', {}),
  T('wait_for_human', 'Hand control to the user (login, bot check, payment) and wait.', {}),
  T('finish', 'Finish the task with a summary.', { summary: { type: 'string' } }),
  T('other', 'Another browser action.', { tool: { type: 'string' } }),
];

function inputOf(s: TrajStep): Record<string, unknown> {
  const i: Record<string, unknown> = {};
  if (s.action === 'navigate' && typeof s.value === 'string') i.url = s.value;
  if (s.target?.role) i.role = s.target.role;
  if (s.target?.name) i.name = s.target.name;
  else if (s.target?.element) i.name = s.target.element;
  if (s.action === 'press' && typeof s.value === 'string') i.key = s.value;
  else if (s.value !== undefined && s.action !== 'navigate') i.value = s.value;
  if (s.action === 'other') i.tool = s.tool;
  return i;
}

function observation(s: TrajStep): string {
  const lines: string[] = [];
  if (s.action === 'wait_for_human') return 'The user took over and finished this part (not observed).';
  lines.push(s.result.ok ? (s.result.noop ? 'ok, but nothing changed on the page' : 'ok') : `error: ${s.result.error ?? 'failed'}`);
  if (s.obs?.url) lines.push(`url: ${s.obs.url}`);
  if (s.obs?.title) lines.push(`title: ${s.obs.title}`);
  if (s.obs?.excerpt?.length) lines.push('elements:', ...s.obs.excerpt.map((x) => `- ${x}`));
  return lines.join('\n');
}

/** Steps that become tool calls: browser actions and the agent-level internal tools; not shell/file tools. */
const useful = (s: TrajStep, i: number, all: TrajStep[]) => s.action !== 'tool' && !(s.action === 'snapshot' && !s.obs)
  && !(s.action === 'wait_for_human' && i > 0 && all[i - 1].action === 'wait_for_human'); // one hand-off call per human stretch

export function toExample(r: Rec, format: ExportOptions['format']): Record<string, unknown> {
  const steps = r.steps.filter((s) => s.action !== 'tool').filter(useful);
  const user = `Task: ${r.task.goal}\nSite: ${r.task.site ?? '-'}\nIntent: ${r.task.intent}${r.task.dry_run ? '\nDry run: stop before paying.' : ''}`;
  const final = r.outcome?.status === 'success' ? `Done. ${r.outcome?.note ?? ''}`.trim() : `Stopped: ${r.outcome?.failure?.code ?? r.outcome?.status ?? 'unknown'}. ${r.outcome?.note ?? ''}`.trim();
  const metadata = {
    run_id: r.run_id, site: r.task.site, intent: r.task.intent, mode: r.mode, status: r.outcome?.status,
    label: r.outcome?.status === 'success' && r.labels.user_rating !== -1 ? 'positive' : 'negative',
    user_rating: r.labels.user_rating, rules_hash: r.rules_hash, schema: r.schema,
    ...(r.outcome?.eval ? { eval: true } : {}), ...(r.privacy.dropped.human_steps ? { human_steps: r.privacy.dropped.human_steps } : {}),
  };
  if (format === 'anthropic') {
    const messages: unknown[] = [{ role: 'user', content: user }];
    for (const s of steps) {
      const id = `toolu_s${s.idx}`;
      messages.push({ role: 'assistant', content: [{ type: 'tool_use', id, name: s.action, input: inputOf(s) }] });
      messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: observation(s), ...(s.result.ok ? {} : { is_error: true }) }] });
    }
    messages.push({ role: 'assistant', content: final });
    return { system: SYSTEM, tools: TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: { type: 'object', properties: t.props, required: t.required } })), messages, metadata };
  }
  const messages: unknown[] = [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }];
  for (const s of steps) {
    const id = `call_s${s.idx}`;
    messages.push({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: s.action, arguments: JSON.stringify(inputOf(s)) } }] });
    messages.push({ role: 'tool', tool_call_id: id, content: observation(s) });
  }
  messages.push({ role: 'assistant', content: final });
  return { messages, tools: TOOLS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: { type: 'object', properties: t.props, required: t.required } } })), metadata };
}

export function selectForExport(recs: Rec[], o: Omit<ExportOptions, 'format' | 'set'>): Rec[] {
  const okOnly = o.okOnly !== false;
  return recs.filter((r) => r.state === 'ended' && !r._incomplete && r.outcome
    && (o.includeEval || !(r.outcome.eval || r.task.source === 'eval'))
    && (!o.since || r.started_at >= o.since)
    && (!okOnly || (r.outcome.status === 'success' && r.labels.user_rating !== -1)));
}

/** JSONL lines (no trailing newline). Records that fail the secret check are skipped (counted in `skipped`). */
export function exportLines(recs: Rec[], o: ExportOptions, stats?: { skipped: number }): string[] {
  const out: string[] = [];
  for (const r of selectForExport(recs, o)) {
    const ex = toExample(r, o.format);
    if (secretIn(ex, o.set)) { if (stats) stats.skipped++; continue; }
    out.push(JSON.stringify(ex));
  }
  return out;
}
