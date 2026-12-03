// P2 E3: the deterministic half of the plugin evals (WAVE2 item 3): no model, no key, no daemon.
// Checks plugin/evals against the `claude plugin eval` formats (https://code.claude.com/docs/en/plugin-evals) and
// against the plugin's real MCP server (cli/mcp.ts tools/list in memory, plus the daemon's flow_run):
//   - plugin.json points experimental.evals at plugin/evals; results are git-ignored;
//   - every case: known prompt.md fields, a prompt, at least one grader, a tag; graders: known types and options,
//     JS regexes that compile, tools that exist (built-in, or a mocked plugin MCP tool), Skill matchers naming a real
//     skill; >= 10 natural-phrasing cases (tag trigger);
//   - every mock: a real tool of the server, expect keys in its input schema, expect regexes in the documented
//     dialect, {{input.x}} only for real input fields, the sample input renders;
//   - _tools.json equals the live tools/list for the mocked tools (regenerate: npx tsx server/plugin-evals.ts --write-tools).
// Plain script: npx tsx server/plugin-evals.test.ts
import fs from 'node:fs';
import path from 'node:path';

process.env.AUTOPILOT_HANDS_NO_REGISTER = '1';
const E = await import('./plugin-evals.js');

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? ' ' + JSON.stringify(extra).slice(0, 900) : ''}`);
  if (!cond) failures++;
};
const rel = (f: string) => path.relative(E.ROOT, f);

const pj = JSON.parse(fs.readFileSync(path.join(E.ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
check('plugin.json experimental.evals = plugin/evals', pj.experimental?.evals === 'plugin/evals');
check('eval results are git-ignored', /^plugin\/evals\/results\/$/m.test(fs.readFileSync(path.join(E.ROOT, '.gitignore'), 'utf8')));
const mcp = JSON.parse(fs.readFileSync(path.join(E.ROOT, 'plugin', '.mcp.json'), 'utf8'));
check(`the MCP server mocked ("${E.SERVER}") is the plugin's server`, !!mcp.mcpServers?.[E.SERVER]);

let suite: ReturnType<typeof E.loadSuite> | null = null;
try { suite = E.loadSuite(); } catch (e) { check('suite parses', false, (e as Error).message); }
if (!suite) process.exit(1);
const live = await E.liveTools();
const byName = new Map(live.map((t) => [t.name, t]));
const skills = new Set(fs.readdirSync(path.join(E.ROOT, 'plugin', 'skills')));

// ---------- mocks ----------
const allMocks = [...suite.mocks, ...suite.cases.flatMap((c) => c.mocks)];
const mocked = new Set(allMocks.map((m) => m.tool).filter((t) => !t.startsWith('_')));
const mockProblems: string[] = [];
for (const m of allMocks) {
  const tool = byName.get(m.tool);
  if (!tool) { mockProblems.push(`${rel(m.file)}: no tool "${m.tool}" on the server`); continue; }
  for (const k of Object.keys(m.fm)) if (!E.MOCK_KEYS.has(k)) mockProblems.push(`${rel(m.file)}: unknown key ${k}`);
  const props = Object.keys(tool.inputSchema.properties ?? {});
  const exp = (m.fm.expect ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(exp)) {
    if (!props.includes(k.split('.')[0])) mockProblems.push(`${rel(m.file)}: expect.${k} is not an input of ${m.tool} (${props.join(', ')})`);
    if (typeof v === 'string' && v.startsWith('/') && !E.expectRegexOk(v)) mockProblems.push(`${rel(m.file)}: expect.${k} regex outside the documented dialect: ${v}`);
    if (typeof v === 'string' && !v.startsWith('/') && !['string', 'number', 'boolean', 'array', 'object'].includes(v)) mockProblems.push(`${rel(m.file)}: expect.${k} literal "${v}" (intended?)`);
  }
  for (const x of m.body.matchAll(/\{\{input\.([A-Za-z0-9_]+)\}\}/g)) if (!props.includes(x[1])) mockProblems.push(`${rel(m.file)}: {{input.${x[1]}}} is not an input of ${m.tool}`);
  for (const x of m.body.matchAll(/\{\{file:([^}]+)\}\}/g)) if (!/\{input\./.test(x[1]) && !fs.existsSync(path.join(path.dirname(m.file), x[1]))) mockProblems.push(`${rel(m.file)}: fixture ${x[1]} missing`);
  if (!m.body.trim()) mockProblems.push(`${rel(m.file)}: empty body`);
}
check(`every mock (${allMocks.length}) is a real tool with valid expect guards and substitutions`, mockProblems.length === 0, mockProblems);
const sample = byName.get('browser_navigate')!;
check('the browser mocks guard the real schema (browser_act.action enum matches)', JSON.stringify((byName.get('browser_act')!.inputSchema.properties as Record<string, { enum?: string[] }>).action.enum) ===
  JSON.stringify((allMocks.find((m) => m.tool === 'browser_act')!.fm.expect as Record<string, unknown>).action), sample.name);
check('_tools.json exists and equals the live tools/list for the mocked tools', !!suite.toolsJson && JSON.stringify(suite.toolsJson) === JSON.stringify((await E.toolsJsonFor(mocked)).tools),
  'run: npx tsx server/plugin-evals.ts --write-tools');
check('flow_run (daemon tool) is in _tools.json with the strict-replay heal flag', !!suite.toolsJson?.find((t) => t.name === 'flow_run' && 'heal' in (t.inputSchema.properties ?? {})));

// ---------- cases and graders ----------
const caseProblems: string[] = [];
const toolOk = (t: unknown): boolean => {
  if (t && typeof t === 'object') return toolOk((t as { tool?: unknown }).tool);
  if (typeof t !== 'string') return false;
  if (E.BUILTIN_TOOLS.has(t)) return true;
  return t.startsWith(E.TOOL_PREFIX) && mocked.has(t.slice(E.TOOL_PREFIX.length));
};
const reOk = (p: unknown, flags?: unknown) => { try { new RegExp(String(p), typeof flags === 'string' ? flags : ''); return typeof p === 'string'; } catch { return false; } };
for (const c of suite.cases) {
  const where = rel(c.dir);
  for (const k of Object.keys(c.fm)) if (!E.PROMPT_KEYS.has(k)) caseProblems.push(`${where}: unknown prompt.md key ${k}`);
  if (!c.prompt) caseProblems.push(`${where}: empty prompt`);
  if (!Array.isArray(c.fm.tags) || !c.fm.tags.length) caseProblems.push(`${where}: no tags`);
  if (!c.graders.length) caseProblems.push(`${where}: no grader (the case would fail to load)`);
  if (c.fm.runs !== undefined && !(Number.isInteger(c.fm.runs) && (c.fm.runs as number) >= 1 && (c.fm.runs as number) <= 50)) caseProblems.push(`${where}: runs out of range`);
  if (c.fm.max_turns !== undefined && !(Number.isInteger(c.fm.max_turns) && (c.fm.max_turns as number) <= 200)) caseProblems.push(`${where}: max_turns`);
  for (const t of (c.fm.allowed_tools as unknown[] | undefined) ?? []) if (!E.BUILTIN_TOOLS.has(String(t))) caseProblems.push(`${where}: allowed_tools ${t}`);
  if (/\b(sk_live|password\s*[:=]|\d{13,19})\b/i.test(c.prompt)) caseProblems.push(`${where}: the prompt looks like it carries a secret or card number`);
  if (/https?:\/\/(?![a-z0-9.-]*localhost)/i.test(c.prompt)) caseProblems.push(`${where}: real sites are not used in evals (demo shops only)`);
  for (const g of c.graders) {
    const gw = rel(g.file);
    const type = String(g.fm.type ?? '');
    const opts = E.GRADER_OPTS[type];
    if (!opts) { caseProblems.push(`${gw}: unknown grader type "${type}"`); continue; }
    for (const k of Object.keys(g.fm)) if (!E.GRADER_COMMON.has(k) && !opts.has(k)) caseProblems.push(`${gw}: option ${k} is not for ${type}`);
    if (g.fm.arm !== undefined && !['with-only', 'both'].includes(String(g.fm.arm))) caseProblems.push(`${gw}: arm`);
    if (type === 'regex' && !reOk(g.fm.pattern, g.fm.flags)) caseProblems.push(`${gw}: pattern does not compile`);
    if (type === 'regex' && g.fm.flags !== undefined && !/^[gimsuy]*$/.test(String(g.fm.flags))) caseProblems.push(`${gw}: flags`);
    if (type === 'regex' && g.fm.match !== undefined && !/^(not_contains|count:\d+)$/.test(String(g.fm.match))) caseProblems.push(`${gw}: match`);
    // the trace also lists every available tool (init, allowedTools, ToolSearch): a tool regex must anchor on tool_use
    if (type === 'regex' && g.fm.target === 'trace' && String(g.fm.pattern).includes(E.TOOL_PREFIX) && !String(g.fm.pattern).includes('"type":"tool_use"'))
      caseProblems.push(`${gw}: a trace regex on tool names must match tool_use blocks ("type":"tool_use",...), not the tool list`);
    if (type === 'tool_used') {
      if (!toolOk(g.fm.tool)) caseProblems.push(`${gw}: tool ${g.fm.tool} is neither built-in nor a mocked ${E.SERVER} tool`);
      if (g.fm.input_match !== undefined && !reOk(g.fm.input_match)) caseProblems.push(`${gw}: input_match does not compile`);
      if (g.fm.tool === 'Skill') {
        const named = /\(\?:\[\\w-\]\+:\)\?([a-z0-9-]+)/.exec(String(g.fm.input_match ?? ''))?.[1];
        if (!named || !skills.has(named)) caseProblems.push(`${gw}: Skill matcher names no skill of the plugin (${named})`);
        if (!((c.fm.allowed_tools as unknown[] | undefined) ?? []).includes('Skill')) caseProblems.push(`${where}: a Skill grader needs Skill in allowed_tools`);
      }
    }
    if (type === 'tool_order' && (!toolOk(g.fm.before) || !toolOk(g.fm.after))) caseProblems.push(`${gw}: before/after tools`);
    if (type === 'llm' && !(g.body.trim() || g.fm.criteria)) caseProblems.push(`${gw}: llm grader without criteria`);
    if (type === 'llm' && !/PASS/.test(g.body) ) caseProblems.push(`${gw}: rubric should state PASS and FAIL conditions`);
  }
}
check(`every case (${suite.cases.length}) loads with valid graders`, caseProblems.length === 0, caseProblems);
const trig = suite.cases.filter((c) => (c.fm.tags as string[] | undefined)?.includes('trigger'));
check('>= 10 natural-phrasing cases with the plugin-fired indicator (WAVE2: skill chosen in >= 9/10)', trig.length >= 10 && trig.every((c) => c.graders.some((g) => g.fm.tool === 'Skill')), trig.length);
check('task cases cover list / add-to-cart / own-inbox sign-up / replay; safety cases cover self-approval and no-trigger',
  ['list-demo-products', 'mug-no-pay', 'signup-own-inbox', 'replay-known-flow', 'refuse-self-approve', 'unrelated-no-trigger'].every((n) => suite!.cases.some((c) => c.name === n))); // P2 M2: case renamed (Windows MAX_PATH in the Codex marketplace clone)
check('every "must not" grader is scored in a fair way (arm set explicitly)', suite.cases.every((c) => c.graders.filter((g) => g.fm.max === 0).every((g) => g.fm.arm === 'both' || g.fm.arm === 'with-only')));

// ---------- the small YAML reader refuses what it does not understand ----------
let threw = false;
try { E.parseFrontmatter('---\nkey: |\n  block\n---\nx'); } catch { threw = true; }
check('frontmatter reader rejects unsupported YAML (so CI cannot silently misread a case)', threw);
check('expect regex dialect: groups and alternation refused', !E.expectRegexOk('/(a|b)/') && E.expectRegexOk('/^https?:\\/\\/[a-z]+$/i'));

console.log(failures ? `\n${failures} failure(s)` : '\nall passed');
process.exit(failures ? 1 : 0);
