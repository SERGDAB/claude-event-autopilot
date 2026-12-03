// P2 E3: support for the plugin's `claude plugin eval` suite (plugin/evals, WAVE2 item 3).
//   - liveTools(): the real tools/list of the plugin's MCP server (cli/mcp.ts, in memory, no daemon) plus the daemon's
//     flow_run (server/learn/tools.ts), so mocks carry real descriptions and input schemas (`_tools.json`);
//   - loadSuite(): parses every case, grader and mock with the field sets the plugin-eval docs define
//     (https://code.claude.com/docs/en/plugin-evals) so CI can check the suite without a model or a key;
//   - `npx tsx server/plugin-evals.ts --write-tools` regenerates plugin/evals/mocks/autopilot/_tools.json.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EVAL_DIR = path.join(ROOT, 'plugin', 'evals');
export const SERVER = 'autopilot'; // plugin/.mcp.json
export const PLUGIN = 'autopilot'; // .claude-plugin/plugin.json
export const TOOL_PREFIX = `mcp__plugin_${PLUGIN}_${SERVER}__`;

export type ToolDef = { name: string; description?: string; inputSchema: { type: 'object'; properties?: Record<string, unknown>; required?: string[]; [k: string]: unknown } };

/** The MCP server's tools/list (hands + delegate tools) and the daemon-provided flow_run/flow_repair. */
export async function liveTools(): Promise<ToolDef[]> {
  process.env.AUTOPILOT_HANDS_NO_REGISTER ??= '1';
  const { createAutopilotMcp } = await import('../cli/mcp.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { server } = createAutopilotMcp();
  server.oninitialized = () => {}; // no daemon: the daemon's extra tools are added below from their source
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const c = new Client({ name: 'plugin-evals', version: '1.0.0' });
  await c.connect(b);
  const list = (await c.listTools()).tools as ToolDef[];
  await c.close();
  await server.close();
  const { flowTools } = await import('./learn/tools.js');
  const ft = flowTools({ bus: { emit() {}, subscribe: () => () => {}, backlog: () => [] }, redactor: { redact: (s: string) => s, add() {} } as never, getCtl: () => null }) as unknown as { name: string; description: string; inputSchema: z.ZodRawShape }[];
  for (const t of ft) {
    const js = z.toJSONSchema(z.object(t.inputSchema)) as ToolDef['inputSchema'];
    delete (js as Record<string, unknown>).$schema;
    list.push({ name: t.name, description: t.description, inputSchema: js });
  }
  return list.map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), inputSchema: t.inputSchema }));
}

// ---------- a small YAML-frontmatter reader (the subset this suite uses; anything else is an error) ----------

type Y = string | number | boolean | null | Y[] | { [k: string]: Y };
function scalar(s: string): Y {
  const t = s.trim();
  if (t === '') return null;
  if (/^'.*'$/.test(t)) return t.slice(1, -1).replace(/''/g, "'");
  if (/^".*"$/.test(t)) return JSON.parse(t);
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (t === 'true' || t === 'false') return t === 'true';
  if (t.startsWith('[') && t.endsWith(']')) return splitFlow(t.slice(1, -1)).map(scalar);
  if (t.startsWith('{') && t.endsWith('}')) { // flow map of scalars, e.g. { tool: X, input_match: '...' }
    const o: Record<string, Y> = {};
    for (const part of splitFlow(t.slice(1, -1))) {
      const kv = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(part);
      if (!kv) throw new Error(`unsupported flow map entry: ${part}`);
      o[kv[1]] = scalar(kv[2]);
    }
    return o;
  }
  if (/^[\[{>|&*!%@`]/.test(t)) throw new Error(`unsupported YAML value: ${t}`);
  return t;
}
function splitFlow(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q: string | null = null;
  for (const ch of s) {
    if (q) { cur += ch; if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === ',') { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map((x) => x.trim()).filter((x) => x !== '');
}
export function parseFrontmatter(text: string): { fm: Record<string, Y>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { fm: {}, body: text };
  const fm: Record<string, Y> = {};
  let parent: string | null = null;
  for (const raw of m[1].split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const ind = raw.length - raw.trimStart().length;
    const kv = /^([A-Za-z0-9_.-]+):(?:\s+(.*))?$/.exec(raw.trim());
    if (!kv) throw new Error(`unsupported frontmatter line: ${raw}`);
    const [, k, v] = kv;
    if (ind === 0) {
      if (v === undefined || v === '') { fm[k] = {}; parent = k; } else { fm[k] = scalar(v); parent = null; }
    } else {
      if (!parent || ind !== 2) throw new Error(`unsupported nesting: ${raw}`);
      (fm[parent] as Record<string, Y>)[k] = scalar(v ?? '');
    }
  }
  return { fm, body: m[2] };
}

// ---------- the documented field sets ----------

export const PROMPT_KEYS = new Set(['schema_version', 'name', 'description', 'tags', 'plugins', 'runs', 'expected_outcome', 'model', 'max_turns', 'timeout_seconds', 'allowed_tools', 'disallowed_tools', 'append_system_prompt', 'env']);
export const GRADER_COMMON = new Set(['type', 'weight', 'arm']);
export const GRADER_OPTS: Record<string, Set<string>> = {
  regex: new Set(['pattern', 'flags', 'match', 'target']),
  tool_used: new Set(['tool', 'input_match', 'min', 'max']),
  tool_order: new Set(['before', 'after']),
  file_exists: new Set(['path', 'exists']),
  llm: new Set(['criteria', 'focus']),
  baseline: new Set(['baseline_file', 'criteria']),
};
export const MOCK_KEYS = new Set(['type', 'expect', 'error', 'abort_when', 'tools']);
export const BUILTIN_TOOLS = new Set(['Read', 'Glob', 'Grep', 'Skill', 'Agent', 'TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskStop', 'Bash', 'Write', 'Edit', 'WebFetch', 'WebSearch', 'PowerShell', 'NotebookEdit']);

/** The `expect:` regex dialect: literals, ., escapes, classes, * + ? {m,n} on one atom, optional ^ and $, flags i/s. */
export function expectRegexOk(v: string): boolean {
  const m = /^\/(.*)\/([is]*)$/.exec(v);
  if (!m) return false;
  const src = m[1];
  if (/[()|]/.test(src.replace(/\\./g, '').replace(/\[[^\]]*\]/g, ''))) return false; // no groups or alternation
  if (/\(\?[=!<]/.test(src) || /\\[1-9]/.test(src)) return false;
  try { new RegExp(src, m[2]); return true; } catch { return false; }
}

export type Grader = { file: string; name: string; fm: Record<string, Y>; body: string };
export type Mock = { file: string; tool: string; fm: Record<string, Y>; body: string };
export type Case = { dir: string; name: string; fm: Record<string, Y>; prompt: string; graders: Grader[]; mocks: Mock[] };

function readMocks(dir: string): Mock[] {
  const sdir = path.join(dir, SERVER);
  if (!fs.existsSync(sdir)) return [];
  return fs.readdirSync(sdir).filter((n) => n.endsWith('.md')).map((n) => {
    const file = path.join(sdir, n);
    const { fm, body } = parseFrontmatter(fs.readFileSync(file, 'utf8'));
    return { file, tool: n.replace(/\.md$/, ''), fm, body };
  });
}

export function loadSuite(dir = EVAL_DIR): { cases: Case[]; mocks: Mock[]; toolsJson: ToolDef[] | null } {
  const cases: Case[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name === 'results' || e.name === 'mocks' || e.name.startsWith('.')) continue;
      const cd = path.join(d, e.name);
      const pm = path.join(cd, 'prompt.md');
      if (!fs.existsSync(pm) && !fs.existsSync(path.join(cd, 'case.yaml'))) { walk(cd); continue; }
      const { fm, body } = parseFrontmatter(fs.readFileSync(pm, 'utf8'));
      const gd = path.join(cd, 'graders');
      const graders = fs.existsSync(gd) ? fs.readdirSync(gd).filter((n) => n.endsWith('.md')).map((n) => {
        const file = path.join(gd, n);
        const g = parseFrontmatter(fs.readFileSync(file, 'utf8'));
        return { file, name: n.replace(/\.md$/, ''), fm: g.fm, body: g.body };
      }) : [];
      cases.push({ dir: cd, name: typeof fm.name === 'string' ? fm.name : e.name, fm, prompt: body.trim(), graders, mocks: readMocks(path.join(cd, 'mocks')) });
    }
  };
  walk(dir);
  const tj = path.join(dir, 'mocks', SERVER, '_tools.json');
  const toolsJson = fs.existsSync(tj) ? (JSON.parse(fs.readFileSync(tj, 'utf8')) as { tools: ToolDef[] }).tools : null;
  return { cases: cases.sort((a, b) => a.name.localeCompare(b.name)), mocks: readMocks(path.join(dir, 'mocks')), toolsJson };
}

/** The `_tools.json` content for the mocked tools: a saved tools/list response. */
export async function toolsJsonFor(mocked: Set<string>): Promise<{ tools: ToolDef[] }> {
  const all = await liveTools();
  return { tools: all.filter((t) => mocked.has(t.name)).sort((a, b) => a.name.localeCompare(b.name)) };
}

export function mockedToolNames(s = loadSuite()): Set<string> {
  return new Set([...s.mocks, ...s.cases.flatMap((c) => c.mocks)].map((m) => m.tool).filter((t) => !t.startsWith('_')));
}

if (process.argv.includes('--write-tools')) {
  const out = await toolsJsonFor(mockedToolNames());
  const file = path.join(EVAL_DIR, 'mocks', SERVER, '_tools.json');
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
  process.stdout.write(`wrote ${path.relative(ROOT, file)} (${out.tools.length} tools)\n`);
  process.exit(0);
}
