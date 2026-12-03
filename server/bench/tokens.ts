// P2 J1: where an operator run's tokens go ("tokens per step and the top three
// token sinks"). Pure: reads Claude Code transcript lines (one file per operator session) and attributes every model
// call's tokens to what was in its context:
//   - prefix: the system prompt and tool definitions (what the call's context holds beyond the transcript's own text);
//   - the task prompt (with a slice's hand-off note);
//   - each tool's results, by tool name ("browser_click results");
//   - the model's own earlier turns (text, tool inputs, thinking) re-read later, and its output when written (5x).
// A context item new since the previous call is written (cache write 1.25x, uncached input 1x); older items and the
// prefix are read (0.1x). Weights are Claude's price ratios to an input token, so shares are shares of the bill.
// Token counts per item are estimated (chars / 4) and scaled to the call's real usage.

export const WEIGHT = { read: 0.1, write: 1.25, input: 1, output: 5 } as const;
export type CallUsage = { input: number; cacheRead: number; cacheWrite: number; output: number };
export type SessionProfile = { file?: string; taskId?: string; calls: number; steps: number; usage: CallUsage; weighted: number; maxContext: number; avgContext: number };
export type TokenProfile = {
  sessions: SessionProfile[];
  calls: number; steps: number; usage: CallUsage;
  /** Input-token equivalents (the weighted sum); per report_step. */
  weighted: number; perStep: number; perCall: number;
  /** Weighted tokens by sink, largest first, with their share of the total. */
  sinks: { name: string; weighted: number; share: number }[];
};

const est = (s: string) => Math.ceil(s.length / 4);
const textOf = (c: unknown): string => {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(textOf).join('\n');
  if (c && typeof c === 'object') {
    const o = c as Record<string, unknown>;
    if (typeof o.text === 'string') return o.text;
    if (o.type === 'image') return 'x'.repeat(6000); // an image is ~1.5k tokens; counted roughly
    if ('content' in o) return textOf(o.content);
  }
  return '';
};
/** "mcp__playwright__browser_click" -> "browser_click"; "mcp__autopilot__report_step" -> "report_step". */
export const shortTool = (n: string) => n.replace(/^mcp__.+?__/, '');

type Item = { cat: string; tokens: number; at: number };

/** The profile of one session (its transcript lines, in order). */
export function profileSession(lines: unknown[], o: { file?: string } = {}): { profile: SessionProfile; sinks: Map<string, number> } {
  const items: Item[] = [];
  const names = new Map<string, string>();
  const sinks = new Map<string, number>();
  const add = (cat: string, w: number) => { if (w > 0) sinks.set(cat, (sinks.get(cat) ?? 0) + w); };
  const seen = new Set<string>();
  const usage: CallUsage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  let calls = 0, steps = 0, maxContext = 0, sumContext = 0;
  let taskId: string | undefined;
  let prefix0: number | undefined;
  for (const raw of lines) {
    const ev = raw as { type?: string; message?: { id?: string; model?: string; role?: string; usage?: Record<string, unknown>; content?: unknown } };
    const m = ev?.message;
    if (!m) continue;
    if (ev.type === 'user') {
      const content = m.content;
      if (typeof content === 'string') {
        taskId ??= /TASK (t_[a-z0-9]+)/i.exec(content)?.[1];
        items.push({ cat: 'task prompt (goal, hand-off)', tokens: est(content), at: calls });
      } else if (Array.isArray(content)) {
        for (const b of content as Record<string, unknown>[]) {
          if (b?.type === 'tool_result') items.push({ cat: `${names.get(String(b.tool_use_id)) ?? 'tool'} results`, tokens: est(textOf(b.content)), at: calls });
          else if (b?.type === 'text') { taskId ??= /TASK (t_[a-z0-9]+)/i.exec(String(b.text))?.[1]; items.push({ cat: 'task prompt (goal, hand-off)', tokens: est(String(b.text ?? '')), at: calls }); }
        }
      }
      continue;
    }
    if (ev.type !== 'assistant' || m.model === '<synthetic>') continue;
    const blocks = Array.isArray(m.content) ? m.content as Record<string, unknown>[] : [];
    const fresh = !!m.id && !seen.has(m.id) && !!m.usage;
    if (fresh) {
      seen.add(m.id!);
      calls++;
      const u = { input: Number(m.usage!.input_tokens) || 0, cacheRead: Number(m.usage!.cache_read_input_tokens) || 0, cacheWrite: Number(m.usage!.cache_creation_input_tokens) || 0, output: Number(m.usage!.output_tokens) || 0 };
      usage.input += u.input; usage.cacheRead += u.cacheRead; usage.cacheWrite += u.cacheWrite; usage.output += u.output;
      const ctx = u.input + u.cacheRead + u.cacheWrite;
      maxContext = Math.max(maxContext, ctx); sumContext += ctx;
      const known = items.reduce((s, i) => s + i.tokens, 0);
      // the prefix is measured once, on the session's first call (context minus the task prompt); later the transcript's
      // items are scaled to the real context (chars/4 under-counts yaml and JSON)
      prefix0 ??= Math.max(0, ctx - known);
      const prefix = Math.min(prefix0, ctx);
      const scale = known > 0 ? Math.max(0, ctx - prefix) / known : 1;
      const newer = items.filter((i) => i.at === calls - 1).map((i) => ({ ...i, tokens: i.tokens * scale })); // added since the previous call
      const older = items.filter((i) => i.at < calls - 1).map((i) => ({ ...i, tokens: i.tokens * scale }));
      const newTok = newer.reduce((s, i) => s + i.tokens, 0) + (calls === 1 ? prefix : 0);
      const oldTok = older.reduce((s, i) => s + i.tokens, 0) + (calls === 1 ? 0 : prefix);
      const writeW = u.cacheWrite * WEIGHT.write + u.input * WEIGHT.input;
      const readW = u.cacheRead * WEIGHT.read;
      // the written part goes to what is new, the read part to what is old (either side may absorb the other's rest)
      const spread = (w: number, group: Item[], prefixTok: number, total: number) => {
        if (w <= 0) return;
        if (total <= 0) { add('prefix (system prompt, tool definitions)', w); return; }
        for (const i of group) add(i.cat, (w * i.tokens) / total);
        add('prefix (system prompt, tool definitions)', (w * prefixTok) / total);
      };
      if (newTok > 0) spread(writeW, newer, calls === 1 ? prefix : 0, newTok); else spread(writeW, older, prefix, oldTok);
      if (oldTok > 0) spread(readW, older, calls === 1 ? 0 : prefix, oldTok); else spread(readW, newer, calls === 1 ? prefix : 0, newTok);
      add('model output (written)', u.output * WEIGHT.output);
    }
    for (const b of blocks) {
      if (b?.type === 'tool_use') {
        names.set(String(b.id), shortTool(String(b.name ?? 'tool')));
        if (/report_step$/.test(String(b.name))) steps++;
        items.push({ cat: 'own earlier turns (re-read)', tokens: est(JSON.stringify(b.input ?? {})) + 10, at: calls });
      } else if (b?.type === 'text' || b?.type === 'thinking') items.push({ cat: 'own earlier turns (re-read)', tokens: est(String(b.text ?? b.thinking ?? '')), at: calls });
    }
  }
  const weighted = [...sinks.values()].reduce((s, x) => s + x, 0);
  return { profile: { ...(o.file ? { file: o.file } : {}), ...(taskId ? { taskId } : {}), calls, steps, usage, weighted: Math.round(weighted), maxContext, avgContext: calls ? Math.round(sumContext / calls) : 0 }, sinks };
}

/** The profile of a run: several sessions (each a list of transcript lines). Sessions with no model call are left out. */
export function profileRun(sessions: { file?: string; lines: unknown[] }[]): TokenProfile {
  const all = new Map<string, number>();
  const out: SessionProfile[] = [];
  for (const s of sessions) {
    const r = profileSession(s.lines, s.file ? { file: s.file } : {});
    if (!r.profile.calls) continue;
    out.push(r.profile);
    for (const [k, v] of r.sinks) all.set(k, (all.get(k) ?? 0) + v);
  }
  const usage: CallUsage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  for (const p of out) { usage.input += p.usage.input; usage.cacheRead += p.usage.cacheRead; usage.cacheWrite += p.usage.cacheWrite; usage.output += p.usage.output; }
  const weighted = [...all.values()].reduce((s, x) => s + x, 0);
  const calls = out.reduce((s, p) => s + p.calls, 0);
  const steps = out.reduce((s, p) => s + p.steps, 0);
  const sinks = [...all.entries()].map(([name, w]) => ({ name, weighted: Math.round(w), share: weighted ? w / weighted : 0 })).sort((a, b) => b.weighted - a.weighted);
  return { sessions: out, calls, steps, usage, weighted: Math.round(weighted), perStep: steps ? Math.round(weighted / steps) : 0, perCall: calls ? Math.round(weighted / calls) : 0, sinks };
}

const k = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n));
/** One line for the bench notes: tokens per step and the top 3 sinks. */
export function profileLine(p: TokenProfile): string {
  return `tokens per step ${k(p.perStep)} (input-token equivalents; ${p.steps} report_steps, ${p.calls} calls, ${p.sessions.length} session${p.sessions.length === 1 ? '' : 's'}, avg context ${k(Math.round(p.sessions.reduce((s, x) => s + x.avgContext * x.calls, 0) / Math.max(1, p.calls)))}) · top sinks: ${p.sinks.slice(0, 3).map((s) => `${s.name} ${Math.round(s.share * 100)}%`).join(', ')}`;
}

/** The markdown block of a run: one row per session, then the sinks. */
export function profileMarkdown(p: TokenProfile, title = 'Tokens'): string[] {
  return [
    `**${title}:** ${profileLine(p)}`, '',
    '| Session | Calls | report_steps | Cache read | Cache write | Output | Avg context | Weighted | Per step |', '|---|---|---|---|---|---|---|---|---|',
    ...p.sessions.map((s) => `| ${s.taskId ?? s.file ?? '-'} | ${s.calls} | ${s.steps} | ${s.usage.cacheRead} | ${s.usage.cacheWrite} | ${s.usage.output} | ${s.avgContext} | ${s.weighted} | ${s.steps ? Math.round(s.weighted / s.steps) : '-'} |`),
    '', '| Sink | Weighted tokens | Share |', '|---|---|---|',
    ...p.sinks.slice(0, 8).map((s) => `| ${s.name} | ${s.weighted} | ${Math.round(s.share * 100)}% |`), '',
  ];
}
