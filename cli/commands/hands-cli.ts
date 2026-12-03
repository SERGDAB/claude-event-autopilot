// P2 C4: the cheap CLI path for hands mode (`autopilot hands <cmd>`), for Codex, Cursor or any shell agent: the same
// /api/hands endpoints as the MCP server (same BrowserGuard, vault, purchase gate), plain-text output, no tool schemas
// in the agent's context. Questions for the user come back as "NEEDS USER: ..." with how they answer (cockpit or
// their own terminal); there is no elicitation on this path.
//
// The session handle is kept in AUTOPILOT_HOME/hands-cli/<session>.json (default session "default"). CLI sessions have
// no heartbeat process; the daemon ends them after 10 min without a call (idle limit), after 30 min without any CLI
// command even while a question is open, or with `autopilot hands stop`.
import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';

type Reply = { done: true; result: { content: { type: string; text?: string }[]; isError?: boolean } } | { done: false; callId: string };
type Pending = { state: string; question?: { id: string; text: string; kind: string; options?: string[] }; isPurchase?: boolean; wall?: boolean };
type Sess = { taskId: string; handle: string; at: string };

/** A 13-19 digit number passing Luhn: a card number typed literally. */
export function looksLikeCard(v: string): boolean {
  const d = v.replace(/[\s-]/g, '');
  if (!/^\d{13,19}$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

async function deps() {
  const { paths } = await import('../../server/config.js');
  const d = await import('../daemon.js');
  return { paths, ...d };
}

function sessFile(home: string, name: string) {
  return path.join(home, 'hands-cli', `${name.replace(/[^a-z0-9_-]/gi, '_') || 'default'}.json`);
}
function readSess(home: string, name: string): Sess | null {
  try { const j = JSON.parse(fs.readFileSync(sessFile(home, name), 'utf8')); return j?.taskId && j?.handle ? j : null; } catch { return null; }
}

const out = (s: string) => process.stdout.write(s.endsWith('\n') ? s : s + '\n');
const textOf = (r: Extract<Reply, { done: true }>['result']) => (r.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n');

function needsUser(taskId: string, p: Pending): string {
  const q = p.question!;
  const how = p.wall
    ? 'A bot check is showing in the Autopilot window. The user solves it there; Autopilot continues by itself. Run `autopilot hands wait` (repeat until it says the action finished).'
    : p.isPurchase
      ? `Only the user can approve this purchase, with their approval PIN, in the Autopilot cockpit (autopilot board) or with \`autopilot answer ${taskId} approve\` in their own terminal. Then run \`autopilot hands wait\`.`
      : q.kind === 'approval'
        ? `The user approves or denies it in the Autopilot cockpit (autopilot board). Do not approve it yourself. Then run \`autopilot hands wait\`.`
        : `Ask the user word for word, then \`autopilot answer ${taskId} "<their reply>"\` and \`autopilot hands wait\`.`;
  return `NEEDS USER (${q.kind}): ${q.text}\n${how}`;
}

async function settle(i: Awaited<ReturnType<typeof deps>>, info: { url: string; token: string; pid: number }, s: Sess, r: Reply, maxMs = 45_000): Promise<number> {
  const deadline = Date.now() + maxMs;
  const hdr = { headers: { 'x-hands-handle': s.handle } };
  let wallSaid = false;
  while (!r.done) {
    await i.api(info, 'POST', `/api/hands/${encodeURIComponent(s.taskId)}/heartbeat`, {}, hdr).catch(() => {}); // P2 C4: CLI contact
    const p = await i.api<Pending>(info, 'GET', `/api/hands/pending/${encodeURIComponent(s.taskId)}`).catch(() => null);
    if (p?.state === 'needs_user' && p.question && p.wall) {
      // a bot check resolves itself when the user has solved it: keep waiting (window to front once)
      if (!wallSaid) { wallSaid = true; await i.api(info, 'POST', '/api/hands/front').catch(() => {}); process.stderr.write(`Waiting: ${p.question.text}\n`); }
    } else if (p?.state === 'needs_user' && p.question) {
      fs.writeFileSync(path.join(path.dirname(sessFile(i.paths.home, 'x')), `${s.taskId}.call`), r.callId);
      out(needsUser(s.taskId, p));
      return 3;
    }
    if (Date.now() > deadline) {
      fs.writeFileSync(path.join(path.dirname(sessFile(i.paths.home, 'x')), `${s.taskId}.call`), r.callId);
      out('Still running. Run `autopilot hands wait` for the result.');
      return 2;
    }
    try { r = await i.api<Reply>(info, 'GET', `/api/hands/${encodeURIComponent(s.taskId)}/result/${r.callId}?wait=10`, undefined, { ...hdr, timeoutMs: 20_000 }); }
    catch (e) { out(`The action result is gone (${(e as Error).message}). Check the page with \`autopilot hands snap\`; do not repeat a payment step blindly.`); return 1; }
  }
  try { fs.unlinkSync(path.join(path.dirname(sessFile(i.paths.home, 'x')), `${s.taskId}.call`)); } catch { /* none */ }
  out(textOf(r.result));
  return r.result.isError ? 1 : 0;
}

export function registerHandsCli(program: Command) {
  const h = program.command('hands').description('hands mode from any shell (Codex, Cursor): drive Autopilot\'s gated browser with short commands')
    .option('--session <name>', 'session name (one per agent)', 'default');
  const name = () => String(h.opts().session ?? 'default');

  async function run(tool: string, input: Record<string, unknown>) {
    const i = await deps();
    const s = readSess(i.paths.home, name());
    if (!s) { out('No hands session. Run `autopilot hands start "<goal>" --site <domain>` first.'); process.exitCode = 1; return; }
    const info = await i.ensureServer();
    const pendingCall = (() => { try { return fs.readFileSync(path.join(i.paths.home, 'hands-cli', `${s.taskId}.call`), 'utf8').trim(); } catch { return ''; } })();
    if (pendingCall) { out('An earlier action is still waiting. Run `autopilot hands wait` first.'); process.exitCode = 1; return; }
    const r = await i.api<Reply>(info, 'POST', `/api/hands/${encodeURIComponent(s.taskId)}/call?wait=20`, { tool, input }, { headers: { 'x-hands-handle': s.handle }, timeoutMs: 40_000 })
      .catch((e) => { out(`Autopilot: ${(e as Error).message}`); return null; });
    if (!r) { process.exitCode = 1; return; }
    process.exitCode = await settle(i, info, s, r);
    if (tool === 'hands_finish' && process.exitCode === 0) { try { fs.unlinkSync(sessFile(i.paths.home, name())); } catch { /* gone */ } }
  }

  h.command('start <goal>').description('start a session (prints the task id); name the site(s) in the goal or with --site')
    .option('--site <domain>', 'main site domain').action(async (goal: string, o: { site?: string }) => {
      const i = await deps();
      const info = await i.ensureServer();
      const old = readSess(i.paths.home, name());
      if (old) { // one session per name: end the previous one instead of leaving it to hold the queue
        await i.api(info, 'POST', `/api/tasks/${encodeURIComponent(old.taskId)}/cancel`).catch(() => {});
        try { fs.unlinkSync(path.join(i.paths.home, 'hands-cli', `${old.taskId}.call`)); } catch { /* none */ }
        process.stderr.write(`Ended the previous session ${old.taskId} (session "${name()}").\n`);
      }
      const r = await i.api<{ task_id: string; handle: string; state: string; profileFields: string[] }>(info, 'POST', '/api/hands/start', { goal, ...(o.site ? { site: o.site } : {}), cli: true, projectDir: process.cwd() });
      fs.mkdirSync(path.join(i.paths.home, 'hands-cli'), { recursive: true });
      fs.writeFileSync(sessFile(i.paths.home, name()), JSON.stringify({ taskId: r.task_id, handle: r.handle, at: new Date().toISOString() }), { mode: 0o600 });
      out(`Started ${r.task_id} (${r.state}). Profile fields for {{profile.<field>}}: ${r.profileFields.join(', ') || 'none'}.\nNext: autopilot hands open <url>`);
    });
  h.command('open <url>').description('open a URL').action((url: string) => run('browser_navigate', { url }));
  h.command('back').description('go back').action(() => run('browser_back', {}));
  h.command('snap').description('interactive snapshot (refs to act on)').option('--full', 'the whole page tree').action((o: { full?: boolean }) => run('browser_snapshot', o.full ? { full: true } : {}));
  h.command('find <text>').description('find elements by text').action((t: string) => run('browser_find', { text: t }));
  h.command('text').description('visible page text').action(() => run('read_page_text', {}));
  h.command('click <ref>').description('click an element by ref').action((ref: string) => run('browser_act', { action: 'click', ref }));
  h.command('hover <ref>').description('hover an element').action((ref: string) => run('browser_act', { action: 'hover', ref }));
  h.command('fill <ref> <value>').description('type into a field; use placeholders ({{profile.x}}, {{vault:site/password}}) for personal data').action((ref: string, value: string) => {
    if (looksLikeCard(value)) { out('Refused: that looks like a card number. Never type card numbers; use request_purchase and {{card:default/number}} after approval, or hand off.'); process.exitCode = 1; return; }
    return run('browser_act', { action: 'fill', ref, value });
  });
  h.command('select <ref> <value>').description('choose an option').action((ref: string, value: string) => run('browser_act', { action: 'select', ref, value }));
  h.command('press <key>').description('press a key (Enter, Escape, Tab, arrows...)').action((key: string) => run('browser_act', { action: 'press', key }));
  h.command('handoff <instructions>').description('ask the user to do a step in the Autopilot window (login, check); waits').action((t: string) => run('browser_handoff', { instructions: t }));
  h.command('routes <domain>').description('cheap structured routes for a site the task names').option('--product <handle>').action((d: string, o: { product?: string }) => run('site_routes', { domain: d, ...(o.product ? { product: o.product } : {}) }));
  h.command('purchase <json>').description('request_purchase with the order summary as JSON {merchant, items:[{name,qty,price}], shipping, total, currency, payment}').action((j: string) => {
    let input: Record<string, unknown>;
    try { input = JSON.parse(j); } catch { out('purchase needs JSON.'); process.exitCode = 1; return; }
    return run('request_purchase', input);
  });
  h.command('finish <summary>').description('end the session').option('--data <json>', 'small JSON result').action((summary: string, o: { data?: string }) => {
    let data: unknown;
    if (o.data) { try { data = JSON.parse(o.data); } catch { out('--data must be JSON.'); process.exitCode = 1; return; } }
    return run('hands_finish', { summary, ...(data !== undefined ? { data } : {}) });
  });
  h.command('wait').description('wait (≤45 s) for a pending action or question').action(async () => {
    const i = await deps();
    const s = readSess(i.paths.home, name());
    if (!s) { out('No hands session.'); process.exitCode = 1; return; }
    const info = await i.ensureServer();
    await i.api(info, 'POST', `/api/hands/${encodeURIComponent(s.taskId)}/heartbeat`, {}, { headers: { 'x-hands-handle': s.handle } }).catch(() => {}); // P2 C4: CLI contact
    const f = path.join(i.paths.home, 'hands-cli', `${s.taskId}.call`);
    let callId = '';
    try { callId = fs.readFileSync(f, 'utf8').trim(); } catch { /* none */ }
    if (!callId) {
      const p = await i.api<Pending>(info, 'GET', `/api/hands/pending/${encodeURIComponent(s.taskId)}`).catch(() => null);
      out(p ? (p.state === 'needs_user' && p.question ? needsUser(s.taskId, p) : `State: ${p.state}. Nothing pending.`) : 'The session is gone.');
      return;
    }
    // re-check the question first: answered meanwhile -> keep waiting for the result
    const p = await i.api<Pending>(info, 'GET', `/api/hands/pending/${encodeURIComponent(s.taskId)}`).catch(() => null);
    if (p?.state === 'needs_user' && p.question && !p.wall) { out(needsUser(s.taskId, p)); process.exitCode = 3; return; }
    try { fs.unlinkSync(f); } catch { /* raced */ }
    const deadline = Date.now() + 45_000;
    let r: Reply = { done: false, callId };
    while (!r.done && Date.now() < deadline) {
      try { r = await i.api<Reply>(info, 'GET', `/api/hands/${encodeURIComponent(s.taskId)}/result/${callId}?wait=10`, undefined, { headers: { 'x-hands-handle': s.handle }, timeoutMs: 20_000 }); }
      catch (e) { out(`The action result is gone (${(e as Error).message}).`); process.exitCode = 1; return; }
      if (!r.done) {
        const q = await i.api<Pending>(info, 'GET', `/api/hands/pending/${encodeURIComponent(s.taskId)}`).catch(() => null);
        if (q?.state === 'needs_user' && q.question && !q.wall) { fs.writeFileSync(f, callId); out(needsUser(s.taskId, q)); process.exitCode = 3; return; }
      }
    }
    if (!r.done) { fs.writeFileSync(f, callId); out('Still waiting (a bot check or the user). Run `autopilot hands wait` again.'); process.exitCode = 2; return; }
    out(textOf(r.result));
    process.exitCode = r.result.isError ? 1 : 0;
  });
  h.command('stop').description('cancel the session').action(async () => {
    const i = await deps();
    const s = readSess(i.paths.home, name());
    if (!s) { out('No hands session.'); return; }
    const info = await i.ensureServer();
    await i.api(info, 'POST', `/api/tasks/${encodeURIComponent(s.taskId)}/cancel`).catch(() => {});
    try { fs.unlinkSync(sessFile(i.paths.home, name())); } catch { /* gone */ }
    out(`Stopped ${s.taskId}.`);
  });
}
