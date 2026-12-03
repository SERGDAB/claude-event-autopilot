// P2 F1: `autopilot clip [--out file] [--max-mb 3] [--frames dir]`: records the /autopilot:try story as a short clip.
//
// What it does: a throwaway AUTOPILOT_HOME and daemon (never the user's home, flows or browser profile), the bundled
// demo shops, and the plugin MCP server driven by a scripted client that makes exactly the tool calls the `try` skill
// prescribes: run 1 step by step (Autopilot learns the flow), run 2 the same goal replayed with flow_run. No model is in
// the loop, and the clip says so: run 1 is the lower bound of a Claude-driven run (no thinking time).
// Before run 1 a warm-up session on another demo shop starts the browser (so run 1 vs run 2 is not "cold browser vs
// warm browser") and measures the interactive vs full snapshot size on two demo shop pages.
// Frames: the daemon's own screencast (read-only tap, server/clip-tap.ts). Numbers: the daemon's "This run: N s, N
// Autopilot calls" and "saved by replay" lines. Encoding: headless Chrome/Edge draws each frame plus the overlay on a
// canvas and exports a still WebP; server/clip-webp.ts muxes them into an animated WebP. `.mp4`/`.gif` need ffmpeg on
// PATH; without it the .webp is written instead. Writes <out> and <out-without-ext>.json (the numbers artefact).
// A Chrome/Edge window opens while it records. Exit 0 ok, 1 failed, 2 could not start (no browser).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import type { Command } from 'commander';
import { REPO_ROOT } from '../../server/config.js';

export type Frame = { ts: number; b64: string };
type CallMark = { at: number; what: string };
type Run = { label: string; how: string; start: number; end: number; calls: CallMark[]; sec: number; serverCalls: number; line: string };

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const W = 800, H = 500, BAR = 64;

function version(): string {
  try { return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version; } catch { return '?'; }
}

function alive(pid: number) { try { process.kill(pid, 0); return true; } catch { return false; } }

/** End the clip's own daemon and its browser (the daemon is detached: its own process group on POSIX). */
export async function killDaemon(pid: number) {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else { try { process.kill(-pid, 'SIGTERM'); } catch { process.kill(pid, 'SIGTERM'); } }
  } catch { /* gone */ }
  for (let i = 0; i < 50 && alive(pid); i++) await sleep(100);
  if (alive(pid) && process.platform !== 'win32') { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } }
}

/** The daemon of this home, also when the run failed before we read server.json ourselves. */
export function daemonOf(home: string): number | null {
  try { return JSON.parse(fs.readFileSync(path.join(home, 'server.json'), 'utf8')).pid ?? null; } catch { return null; }
}

export async function launchEncoder() {
  const { chromium } = await import('playwright-core');
  let last: unknown;
  for (const channel of ['chrome', 'msedge']) {
    try { return await chromium.launch({ channel, headless: true }); } catch (e) { last = e; }
  }
  const err = new Error(`autopilot clip needs Chrome or Edge (the daemon's browser and the encoder): ${(last as Error)?.message?.split('\n')[0] ?? 'not found'}`);
  (err as Error & { code?: number }).code = 2;
  throw err;
}

/** Tap the daemon's screencast frames (server-sent events). */
export function tapFrames(url: string, token: string, frames: Frame[]): () => void {
  const ac = new AbortController();
  void (async () => {
    try {
      const r = await fetch(`${url}/api/clip/frames`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
      if (!r.ok || !r.body) throw new Error(`frame tap: HTTP ${r.status}`);
      const dec = new TextDecoder();
      let buf = '';
      for await (const part of r.body as unknown as AsyncIterable<Uint8Array>) {
        buf += dec.decode(part, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const ev = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = ev.split('\n').find((l) => l.startsWith('data: '));
          if (!line) continue;
          try { const j = JSON.parse(line.slice(6)); frames.push({ ts: Date.now(), b64: j.jpegBase64 }); } catch { /* partial */ }
        }
      }
    } catch (e) { if (!ac.signal.aborted) process.stderr.write(`[clip] frame tap ended: ${(e as Error).message}\n`); }
  })();
  return () => ac.abort();
}

export type ClipResult = {
  ok: boolean; out?: string; json?: string; bytes?: number; frames?: number; error?: string;
  /** sec: the daemon's own "This run" number (whole seconds, at least 1); ms: wall time measured by the clip client */
  runs?: { run1: { sec: number; ms: number; calls: number }; run2: { sec: number; ms: number; calls: number; replayed: string } };
  savedByReplay?: string; snapshot?: { pages: string[]; interactiveChars: number; fullChars: number; reductionPct: number };
};

async function record(log: (s: string) => void) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-clip-'));
  const env = { ...process.env, AUTOPILOT_HOME: home, AUTOPILOT_PORT: '0', AUTOPILOT_NO_OPEN: '1', AUTOPILOT_CLIP_TAP: '1' } as Record<string, string>;
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(REPO_ROOT, 'bin', 'autopilot.mjs'), 'mcp'], env, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (d) => { stderr = (stderr + d).slice(-3000); });
  const client = new Client({ name: 'autopilot-clip', version: version() });
  const txt = (r: any) => ((r?.content ?? []) as { text?: string }[]).map((c) => c.text ?? '').join('\n');
  let marks: CallMark[] | null = null;
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
    if (marks) marks.push({ at: Date.now(), what: describeCall(name, args) });
    if (r.isError) throw new Error(`${name}: ${txt(r).slice(0, 300)}`);
    return r;
  };
  const frames: Frame[] = [];
  let stopTap = () => {};
  let daemonPid: number | null = null;
  // Ctrl+C / kill: still end the throwaway daemon and its browser
  const onSignal = (sig: NodeJS.Signals) => {
    stopTap();
    const pid = daemonPid ?? daemonOf(home);
    void (pid ? killDaemon(pid) : Promise.resolve()).finally(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* busy */ } process.exit(sig === 'SIGINT' ? 130 : 143); });
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    await client.connect(transport);
    const demo = JSON.parse(txt(await call('autopilot_demo')));
    const shops: Record<string, string> = demo.shops ?? {};
    const shop = shops['nordic-mugs'];
    if (!shop) throw new Error(`the demo shops did not start: ${JSON.stringify(demo).slice(0, 200)}`);
    const info = JSON.parse(fs.readFileSync(path.join(home, 'server.json'), 'utf8'));
    daemonPid = info.pid;
    stopTap = tapFrames(info.url, info.token, frames);

    // warm-up (not shown): start the browser, measure snapshot size on two other demo shops
    const snap = { pages: [] as string[], interactiveChars: 0, fullChars: 0 };
    for (const id of ['kortkongen', 'samlerhjornet']) {
      const u = shops[id];
      if (!u) continue;
      log(`warm-up on ${id}`);
      await call('hands_start', { goal: `Read the front page of ${u} (warm-up for a clip)`, site: new URL(u).hostname });
      await call('browser_navigate', { url: u });
      const small = txt(await call('browser_snapshot'));
      const full = txt(await call('browser_snapshot', { full: true }));
      snap.pages.push(new URL(u).hostname); snap.interactiveChars += small.length; snap.fullChars += full.length;
      await call('hands_finish', { summary: 'warm-up', data: {} });
    }
    await sleep(1500);

    const goal = `Add one Fjord Blue Mug to the cart on ${shop} and report the cart count.`;
    const site = 'nordic-mugs.localhost';
    const runs: Run[] = [];
    const thisRun = (t: string) => {
      const m = /This run: (\d+) s, (\d+) Autopilot calls/.exec(t);
      if (!m) throw new Error(`no "This run" line in: ${t.slice(0, 300)}`);
      return { sec: Number(m[1]), calls: Number(m[2]) };
    };

    log('run 1: step by step');
    marks = [];
    let start = Date.now();
    const s1 = JSON.parse(txt(await call('hands_start', { goal, site })));
    marks = [];
    if (s1.knownFlow) throw new Error('run 1 already has a known flow (the temp home should be empty)');
    await call('browser_navigate', { url: shop });
    await call('browser_snapshot');
    await call('browser_act', { action: 'click', role: 'button', name: 'Add Fjord Blue Mug to cart' });
    await call('browser_find', { text: 'Cart' });
    const f1 = txt(await call('hands_finish', { summary: 'Added one Fjord Blue Mug; cart count 1.', data: { cart: 1 } }));
    let n = thisRun(f1);
    runs.push({ label: 'Run 1', how: 'learning: every step is a tool call', start, end: Date.now(), calls: marks, sec: n.sec, serverCalls: n.calls, line: '' });
    marks = null;
    for (let i = 0; i < 40; i++) { // the flow compiles at task end
      await sleep(250);
      try { if (fs.readdirSync(path.join(home, 'flows'), { recursive: true }).some((f) => String(f).endsWith('.json'))) break; } catch { /* not yet */ }
    }
    await sleep(1000);

    log('run 2: replay');
    start = Date.now();
    marks = [];
    const s2 = JSON.parse(txt(await call('hands_start', { goal, site })));
    marks = [];
    const args = JSON.parse(String(s2.knownFlow ?? '').match(/flow_run\((\{.*?\})\)/)?.[1] ?? 'null');
    if (!args) throw new Error(`run 2 got no knownFlow: ${JSON.stringify(s2).slice(0, 300)}`);
    const fr = txt(await call('flow_run', args));
    const replayed = /Replayed (\d+)\/(\d+) steps/.exec(fr)?.[0] ?? 'replayed';
    const f2 = txt(await call('hands_finish', { summary: 'Replayed: added one Fjord Blue Mug.', data: { cart: 1 } }));
    n = thisRun(f2);
    const saved = f2.split('\n').find((l) => /saved by replay: /.test(l))?.trim() ?? '';
    runs.push({ label: 'Run 2', how: 'replay: the learned flow, one flow_run call', start, end: Date.now(), calls: marks, sec: n.sec, serverCalls: n.calls, line: replayed });
    marks = null;
    await sleep(1200);
    return { runs, saved, frames, snap, home, stderr };
  } catch (e) {
    (e as Error).message += stderr ? `\n${stderr.slice(-800)}` : '';
    throw e;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    stopTap();
    await client.close().catch(() => {});
    const pid = daemonPid ?? daemonOf(home);
    if (pid) await killDaemon(pid);
    // the demo shops exit by themselves once the daemon is gone (DEMO_PARENT_PID); then the home can go
    for (let i = 0; i < 10; i++) { try { fs.rmSync(home, { recursive: true, force: true }); break; } catch { await sleep(500); } }
  }
}

function describeCall(name: string, args: Record<string, unknown>): string {
  if (name === 'browser_navigate') return `browser_navigate ${new URL(String(args.url)).host}`;
  if (name === 'browser_act') return `browser_act ${args.action} "${args.name}"`;
  if (name === 'browser_find') return `browser_find "${args.text}"`;
  if (name === 'flow_run') return 'flow_run (the learned flow)';
  return name;
}

type Out = { key: string; ms: number; draw: Record<string, unknown> };

function timeline(runs: Run[], frames: Frame[], saved: string, meta: { date: string; os: string }): Out[] {
  const out: Out[] = [];
  const push = (key: string, ms: number, draw: Record<string, unknown>) => {
    const last = out.at(-1);
    if (last && last.key === key) last.ms += ms; else out.push({ key, ms, draw });
  };
  push('title', 2600, { card: 'title' });
  // One beat per tool call (playback slowed so each step can be read); the clock shows the real elapsed time.
  const BEAT = 750;
  const frameAt = (t: number) => { let idx = -1; for (let i = 0; i < frames.length && frames[i].ts <= t; i++) idx = i; return idx; };
  let lastIdx = -1;
  runs.forEach((r, ri) => {
    if (ri > 0) push(`between${ri}`, 1600, { card: 'between' });
    const base = { card: 'run', label: r.label, how: r.how };
    const i0 = frameAt(r.start);
    push(`${ri}|start`, BEAT, { ...base, frame: i0 >= 0 ? i0 : lastIdx, clock: '0.0 s', calls: 0, caption: 'hands_start (same goal)' });
    r.calls.forEach((c, ci) => {
      const next = r.calls[ci + 1]?.at ?? r.end + 400;
      let idx = frameAt(Math.min(next, c.at + 400)); // the screencast lags the call a little
      if (idx < 0) idx = lastIdx;
      lastIdx = idx;
      push(`${ri}|${ci}`, BEAT, { ...base, frame: idx, clock: `${((c.at - r.start) / 1000).toFixed(1)} s`, calls: Math.min(r.serverCalls, ci + 1), caption: c.what });
    });
    const fin = frameAt(r.end + 1000);
    if (fin >= 0) lastIdx = fin;
    push(`${ri}|end`, 2200, { ...base, frame: lastIdx, clock: `${((r.end - r.start) / 1000).toFixed(1)} s`, calls: r.serverCalls, caption: r.line ? `done: ${r.line}` : 'done', finished: true });
  });
  push('end', 5500, { card: 'end', runs: runs.map((r) => ({ label: r.label, sec: ((r.end - r.start) / 1000).toFixed(1), calls: r.serverCalls, how: r.how })), saved, ...meta });
  return out;
}

// The page that draws one output frame on a canvas and returns a WebP data URL.
const PAGE = `<!doctype html><html><body style="margin:0;background:#111"><canvas id=c width=${W} height=${H + BAR}></canvas><script>
const c = document.getElementById('c'); const g = c.getContext('2d', { alpha: false });
const F = 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
function txt(s, x, y, size, color, weight, align) { g.font = (weight || 400) + ' ' + size + 'px ' + F; g.fillStyle = color; g.textAlign = align || 'left'; g.fillText(s, x, y); }
function card(lines) { g.fillStyle = '#14161a'; g.fillRect(0, 0, ${W}, ${H + BAR}); lines.forEach(l => txt(l[0], ${W / 2}, l[1], l[2], l[3] || '#e8e8e8', l[4] || 400, 'center')); }
async function img(b64) { const i = new Image(); i.src = 'data:image/jpeg;base64,' + b64; await i.decode(); return i; }
window.draw = async (d, b64, q, w, h) => {
  if (d.card === 'title') card([['Autopilot', 210, 44, '#fff', 700], ['/autopilot:try on the bundled demo shop', 260, 24, '#9ad'], ['The same task twice: run 1 learns it, run 2 replays it.', 320, 20], ['Fake shop, fake products: nothing real is bought.', 360, 16, '#999']]);
  else if (d.card === 'between') card([['Run 2', 250, 40, '#fff', 700], ['Same goal. Autopilot knows this flow now.', 300, 22, '#9ad']]);
  else if (d.card === 'end') {
    card([]);
    txt('What replay saved', ${W / 2}, 90, 32, '#fff', 700, 'center');
    const rows = [['', 'wall time', 'Autopilot calls']].concat(d.runs.map(r => [r.label, r.sec + ' s', String(r.calls)]));
    rows.forEach((r, i) => { const y = 160 + i * 46; const col = i ? '#e8e8e8' : '#888';
      txt(r[0], 230, y, 24, col, i ? 600 : 400); txt(r[1], 430, y, 24, col, 400, 'right'); txt(r[2], 600, y, 24, col, 400, 'right'); });
    txt(d.saved ? d.saved.replace(/ \\(.*$/, '') : 'saved by replay: (no line)', ${W / 2}, 330, 24, '#7d7', 700, 'center');
    txt('Scripted MCP client making the tool calls /autopilot:try makes; no model in the loop,', ${W / 2}, 440, 14, '#999', 400, 'center');
    txt('so a Claude-driven run 1 takes longer (see README). ' + d.os + ', ' + d.date + '. Made with: autopilot clip', ${W / 2}, 462, 14, '#999', 400, 'center');
  } else {
    g.fillStyle = '#000'; g.fillRect(0, 0, ${W}, ${H});
    if (b64) g.drawImage(await img(b64), 0, 0, ${W}, ${H}); else txt('starting the browser...', ${W / 2}, ${H / 2}, 20, '#888', 400, 'center');
    g.fillStyle = '#14161a'; g.fillRect(0, ${H}, ${W}, ${BAR});
    g.fillStyle = d.label === 'Run 1' ? '#e0a040' : '#40b070'; g.fillRect(0, ${H}, 6, ${BAR});
    txt(d.label + '  ', 20, ${H + 28}, 22, '#fff', 700); g.font = '700 22px ' + F; const lw = g.measureText(d.label + '  ').width;
    txt(d.how, 20 + lw, ${H + 28}, 15, '#aaa'); txt(d.caption || '', 20, ${H + 52}, 16, d.finished ? '#7d7' : '#e8e8e8', d.finished ? 700 : 400);
    txt('playback slowed: one beat per call; the clock is real time', ${W - 20}, ${H + 16}, 11, '#777', 400, 'right');
    txt(d.clock, ${W - 170}, ${H + 48}, 26, '#fff', 700, 'right'); txt(d.calls + (d.calls === 1 ? ' call' : ' calls'), ${W - 20}, ${H + 48}, 26, '#fff', 700, 'right');
  }
  if (w === ${W}) return c.toDataURL('image/webp', q);
  const s = document.createElement('canvas'); s.width = w; s.height = h; s.getContext('2d', { alpha: false }).drawImage(c, 0, 0, w, h);
  return s.toDataURL('image/webp', q);
};
</script></body></html>`;

async function encode(outs: Out[], frames: Frame[], q: number, scale: number) {
  const browser = await launchEncoder();
  try {
    const page = await browser.newPage({ viewport: { width: W, height: H + BAR } });
    await page.setContent(PAGE);
    const w = Math.round(W * scale), h = Math.round((H + BAR) * scale);
    const stills: { webp: Buffer; ms: number }[] = [];
    for (const o of outs) {
      const fi = o.draw.frame as number | undefined;
      const b64 = fi !== undefined && fi >= 0 ? frames[fi].b64 : null;
      const url: string = await page.evaluate(([d, b, qq, ww, hh]) => (window as any).draw(d, b, qq, ww, hh), [o.draw, b64, q, w, h] as const);
      stills.push({ webp: Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'), ms: o.ms });
    }
    const { animatedWebp } = await import('../../server/clip-webp.js');
    return { webp: animatedWebp(stills, w, h), stills, w, h };
  } finally { await browser.close().catch(() => {}); }
}

export function ffmpeg(): string | null {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['ffmpeg'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split(/\r?\n/).find(Boolean)?.trim() ?? null : null;
}

export async function makeClip(o: { out?: string; maxMb?: number; frames?: string }, log = (s: string) => process.stderr.write(`[clip] ${s}\n`)): Promise<ClipResult> {
  const out = path.resolve(o.out ?? 'autopilot-try.webp');
  const parsed = path.parse(out);
  const ext = parsed.ext.toLowerCase();
  const sibling = (e: string) => path.join(parsed.dir, parsed.name + e);
  if (ext && !['.webp', '.mp4', '.gif'].includes(ext)) throw new Error(`--out must end in .webp, .mp4 or .gif (got ${parsed.ext})`);
  const maxMb = o.maxMb ?? 3;
  if (!Number.isFinite(maxMb) || maxMb <= 0) throw new Error('--max-mb must be a positive number');
  const maxBytes = maxMb * 1024 * 1024;
  // fail early when there is no browser to encode with (the daemon needs one too)
  await (await launchEncoder()).close();
  const rec = await record(log);
  if (rec.frames.length < 3) throw new Error(`only ${rec.frames.length} screencast frames arrived; is the browser visible?`);
  const meta = { date: new Date().toISOString().slice(0, 10), os: `${os.type()} ${os.release()}` };
  const outs = timeline(rec.runs, rec.frames, rec.saved, meta);
  log(`encoding ${outs.length} frames from ${rec.frames.length} screencast frames`);
  let enc = await encode(outs, rec.frames, 0.6, 1);
  if (enc.webp.length > maxBytes) { log(`${(enc.webp.length / 1e6).toFixed(1)} MB is over budget; retrying smaller`); enc = await encode(outs, rec.frames, 0.42, 0.8); }
  if (enc.webp.length > maxBytes) throw new Error(`clip is ${(enc.webp.length / 1e6).toFixed(1)} MB, over --max-mb ${maxMb}`);

  let file = sibling('.webp');
  if (o.frames) {
    fs.mkdirSync(o.frames, { recursive: true });
    enc.stills.forEach((s, i) => fs.writeFileSync(path.join(o.frames!, `frame-${String(i).padStart(4, '0')}.webp`), s.webp));
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, enc.webp);
  if (ext === '.mp4' || ext === '.gif') {
    const ff = ffmpeg();
    if (!ff) log(`ffmpeg is not on PATH: wrote ${file} (animated WebP) instead of ${path.basename(out)}`);
    else {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-clip-ff-'));
      const q = (f: string) => `'${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`; // ffmpeg concat quoting
      const list = enc.stills.map((s, i) => { const f = path.join(dir, `f${i}.webp`); fs.writeFileSync(f, s.webp); return `file ${q(f)}\nduration ${(s.ms / 1000).toFixed(3)}`; });
      list.push(`file ${q(path.join(dir, `f${enc.stills.length - 1}.webp`))}`);
      fs.writeFileSync(path.join(dir, 'list.txt'), list.join('\n') + '\n');
      const vf = ext === '.gif' ? 'fps=8,split[a][b];[a]palettegen[p];[b][p]paletteuse' : 'fps=25,format=yuv420p,pad=ceil(iw/2)*2:ceil(ih/2)*2';
      const r = spawnSync(ff, ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(dir, 'list.txt'), '-vf', vf, ...(ext === '.mp4' ? ['-movflags', '+faststart'] : []), out], { encoding: 'utf8' });
      fs.rmSync(dir, { recursive: true, force: true });
      if (r.status === 0) file = out; else log(`ffmpeg failed (${(r.stderr ?? '').slice(0, 200)}); kept ${file}`);
    }
  }
  const [r1, r2] = rec.runs;
  const s = rec.snap;
  const result: ClipResult = {
    ok: true, out: file, bytes: fs.statSync(file).size, frames: enc.stills.length,
    runs: { run1: { sec: r1.sec, ms: r1.end - r1.start, calls: r1.serverCalls }, run2: { sec: r2.sec, ms: r2.end - r2.start, calls: r2.serverCalls, replayed: r2.line } },
    savedByReplay: rec.saved,
    ...(s.pages.length ? { snapshot: { pages: s.pages, interactiveChars: s.interactiveChars, fullChars: s.fullChars, reductionPct: Math.round((1 - s.interactiveChars / s.fullChars) * 100) } } : {}),
  };
  const json = sibling('.json');
  const artefact = {
    what: 'autopilot clip: /autopilot:try story (run 1 learns, run 2 replays) on the bundled demo shop',
    driver: 'scripted MCP client making the tool calls of plugin/skills/try (no model in the loop)',
    date: meta.date, os: meta.os, node: process.version, autopilot: version(),
    clip: path.basename(file), bytes: result.bytes, frames: result.frames, size: `${enc.w}x${enc.h}`,
    runs: result.runs, savedByReplay: result.savedByReplay, snapshot: result.snapshot,
  };
  fs.writeFileSync(json, JSON.stringify(artefact, null, 2) + '\n');
  result.json = json;
  return result;
}

export function registerClip(program: Command) {
  program.command('clip')
    .description('record the /autopilot:try story (run 1 learns, run 2 replays) as a short animated clip; a browser window opens')
    .option('--out <file>', 'output file: .webp (default, no ffmpeg needed), .mp4 or .gif (need ffmpeg on PATH)', 'autopilot-try.webp')
    .option('--max-mb <n>', 'size budget in MB (one smaller retry, then fail)', (v) => Number(v), 3)
    .option('--frames <dir>', 'also keep the still frames (WebP) here')
    .option('--story <name>', 'try (default: run 1 learns, run 2 replays), checkout (shop, vault, PIN, order, receipt) or bugbash ("test my app" on demo/bugbash); checkout and bugbash write .mp4/.webm/.gif/.webp without ffmpeg', 'try')
    .option('--formats <list>', 'checkout/bugbash: extra formats next to --out, e.g. gif,webp')
    .action(async (o: { out?: string; maxMb?: number; frames?: string; story?: string; formats?: string }) => {
      try {
        if (o.story && o.story !== 'try') { // P2 L2
          const { STORIES, makeStoryClip } = await import('./clip-story.js');
          if (!(STORIES as readonly string[]).includes(o.story)) throw new Error(`--story must be try, ${STORIES.join(' or ')}`);
          const out = o.out === 'autopilot-try.webp' ? `autopilot-${o.story}.mp4` : o.out;
          const maxMb = o.maxMb === 3 ? 10 : o.maxMb;
          process.stdout.write(JSON.stringify(await makeStoryClip(o.story as 'checkout', { out, maxMb, formats: o.formats?.split(',').map((s) => s.trim()).filter(Boolean) })) + '\n');
          return;
        }
        const r = await makeClip(o);
        process.stdout.write(JSON.stringify(r) + '\n');
      } catch (e) {
        process.stdout.write(JSON.stringify({ ok: false, error: (e as Error).message }) + '\n');
        process.exitCode = (e as { code?: number }).code === 2 ? 2 : 1;
      }
    });
}
