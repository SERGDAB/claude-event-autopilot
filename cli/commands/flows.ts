// P2 B2: `autopilot flows [domain]`, `autopilot flows show <id>`, `autopilot flow export --spec <id> [--out dir]`.
// Learned flows live in AUTOPILOT_HOME/flows (server/learn/store.ts). Every command prints one JSON object.
import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import { listFlows, loadFlow, loadMeta, loadVersions, markVerified, parseFlowId, pickVersion, rejectVersion } from '../../server/learn/store.js';
import { flowDiff } from '../../server/learn/review.js'; // P2 E3
import { flowToSpec } from '../../server/learn/export.js';
import type { Flow } from '../../contracts/flow.js';

const print = (o: unknown) => process.stdout.write(JSON.stringify(o, null, 2) + '\n');

/** "<domain>/<slug>" or "<domain>/<slug>@v3". */
function resolve(idArg: string): Flow | null {
  const m = /^(.+?)(?:@v(\d+))?$/.exec(idArg.trim());
  if (!m || !parseFlowId(m[1])) return null;
  return m[2] ? loadFlow(m[1], Number(m[2])) : pickVersion(m[1]);
}

// ---------- P2 E3: heal-as-diff review ----------

/** Hidden PIN prompt on the user's own terminal (never from a pipe: a coding agent's shell has no TTY). */
async function readPin(prompt: string): Promise<string> {
  const readline = await import('node:readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  const r = rl as unknown as { _writeToOutput: (s: string) => void };
  let muted = false;
  r._writeToOutput = (s: string) => { if (!muted) process.stderr.write(s); };
  return new Promise((res) => { rl.question(prompt, (v) => { rl.close(); process.stderr.write('\n'); res(v); }); muted = true; });
}

/** `id@vN` (version required for approve/reject). */
function idAndVersion(arg: string | undefined): { id: string; version?: number } | null {
  const m = /^(.+?)(?:@v(\d+))?$/.exec((arg ?? '').trim());
  if (!m || !parseFlowId(m[1])) return null;
  return { id: m[1], ...(m[2] ? { version: Number(m[2]) } : {}) };
}

/**
 * approve/reject: the user's own decision. Needs a real terminal (stdin and stdout TTY; Claude Code's shell has none)
 * and the approval PIN when one is set, like a purchase. Approving marks the version verified; reject = never again.
 */
async function decide(kind: 'approve' | 'reject', arg?: string) {
  const p = idAndVersion(arg);
  if (!p || p.version === undefined) { print({ error: `usage: autopilot flows ${kind} <id>@v<N> (see autopilot flows diff <id>)` }); process.exitCode = 2; return; }
  const f = loadFlow(p.id, p.version);
  if (!f) { print({ error: `no valid flow ${arg}` }); process.exitCode = 1; return; }
  if (!(process.stdin.isTTY && process.stdout.isTTY)) { // no env override on purpose: an agent could set it
    print({ error: `Run this yourself in your own terminal: a flow change is approved by a person, not by an AI. Review first: autopilot flows diff ${p.id}@v${p.version}` });
    process.exitCode = 1; return;
  }
  // the approval PIN is the human factor (a terminal can be faked with a pty; the PIN cannot)
  const { hasPin, verifyPin, pinMessage } = await import('../../server/approval-pin.js');
  if (!hasPin()) { print({ error: 'Set your approval PIN first (autopilot pin set, in your own terminal): flow approvals need it, like purchases.' }); process.exitCode = 1; return; }
  const c = verifyPin(await readPin('Approval PIN (hidden): '));
  if (!c.ok) { print({ error: pinMessage(c) }); process.exitCode = 1; return; }
  const ok = kind === 'approve' ? markVerified(p.id, p.version, 'user') : rejectVersion(p.id, p.version);
  const now = loadFlow(p.id, p.version);
  if (!ok) { print({ error: kind === 'reject' ? `${p.id} v${p.version} is not a reviewed change (nothing to reject)` : `${p.id} v${p.version} cannot be approved (${now?.review?.state ?? now?.status})` }); process.exitCode = 1; return; }
  print({ ok: true, flow: `${p.id} v${p.version}`, status: now?.status, review: now?.review?.state ?? null,
    next: kind === 'approve' ? 'Strict replay (--no-heal) now runs this version.' : 'This version is never offered or run again; a repair making the same steps is refused.' });
}

export function registerFlows(program: Command) {
  program.command('flows')
    .description('learned flows (replayable steps from earlier runs): `flows [domain]` lists, `flows show <id>[@vN]` shows one, `flows diff <id>[@vN]` shows a repaired change, `flows approve|reject <id>@vN` decides it (your own terminal)') // P2 E3: diff/approve/reject
    .argument('[domainOrShow]', 'a domain to filter by, or "show" | "diff" | "approve" | "reject"')
    .argument('[id]', 'flow id, e.g. nordic-mugs.localhost/buy-mug or ...@v3')
    .action(async (a?: string, id?: string) => {
      // P2 E3: heal-as-diff
      if (a === 'diff') {
        const p = idAndVersion(id);
        if (!p) { print({ error: 'usage: autopilot flows diff <id>[@vN]' }); process.exitCode = 2; return; }
        const d = flowDiff(p.id, p.version);
        if (!d) { print({ error: `no valid flow ${id}` }); process.exitCode = 1; return; }
        print({ ...d, ...(d.state === 'pending' ? { decide: `autopilot flows approve ${d.id}@v${d.version}  |  autopilot flows reject ${d.id}@v${d.version}  (in your own terminal)` } : {}) });
        return;
      }
      if (a === 'approve' || a === 'reject') return decide(a, id);
      if (a === 'show') {
        if (!id) { print({ error: 'usage: autopilot flows show <id>[@vN]' }); process.exitCode = 2; return; }
        const f = resolve(id);
        if (!f) { print({ error: `no valid flow ${id}` }); process.exitCode = 1; return; }
        const meta = loadMeta(f.id);
        const versions = loadVersions(f.id).map((v) => ({ version: v.version, status: v.status, steps: v.steps.length, ...(v.provenance.parent ? { parent: v.provenance.parent.version } : {}),
          ...(v.review ? { review: { state: v.review.state, label: v.review.label, how: v.review.how } } : {}) })); // P2 E3
        print({ flow: f, runs: meta.runs, versions });
        return;
      }
      print({ flows: listFlows(a).map((f) => ({ ...f, ...(f.lastOk ? { lastOk: new Date(f.lastOk).toISOString() } : {}) })) });
    });

  const flow = program.command('flow').description('one learned flow');
  flow.command('export')
    .description('write a Playwright test spec for a flow (placeholders become env vars; card and pay steps are left out)')
    .requiredOption('--spec <id>', 'flow id, e.g. nordic-mugs.localhost/buy-mug or ...@v2')
    .option('--out <dir>', 'directory to write <slug>.spec.ts into', '.')
    .action((o: { spec: string; out: string }) => {
      const f = resolve(o.spec);
      if (!f) { print({ error: `no valid flow ${o.spec}` }); process.exitCode = 1; return; }
      const spec = flowToSpec(f);
      const dir = path.resolve(o.out);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${f.id.split('/')[1]}.spec.ts`);
      fs.writeFileSync(file, spec.code);
      print({ file, flow: `${f.id} v${f.version}`, steps: spec.steps, omitted: spec.omitted, env: spec.env, warnings: spec.warnings });
    });
}
