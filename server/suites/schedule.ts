// C3: nightly suite runs. Windows: Task Scheduler (schtasks) running a small .cmd in AUTOPILOT_HOME/suites; macOS: a
// launchd agent; Linux: a marked crontab line. Every argument is passed as argv (no shell strings are built from user
// input), the site is a validated domain and the time is HH:MM. The scheduled command pins the suite file's hash: if
// the file changes, the nightly run refuses until the user runs `suite schedule` again (the suite goal is what the
// operator is told to do, so a silently edited file must not run unattended).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT, paths } from '../config.js';
import { isSite, SuiteError } from './schema.js';

export type Plan = {
  platform: 'win32' | 'darwin' | 'linux';
  name: string;
  /** Files to write (path → content). */
  files: Record<string, string>;
  /** Commands to run, as argv arrays. */
  commands: string[][];
  /** What runs at the scheduled time. */
  runs: string[];
  log: string;
};

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
export function parseTime(t: string): { h: number; m: number } {
  const m = TIME.exec(t.trim());
  if (!m) throw new SuiteError(`--daily needs a 24-hour time like 03:00 (got "${t}")`);
  return { h: Number(m[1]), m: Number(m[2]) };
}

export const taskName = (site: string) => `Autopilot suite ${site}`;
export const launchLabel = (site: string) => `no.autopilot.suite.${site}`;
const CRON_MARK = (site: string) => `# autopilot-suite ${site}`;

/** The scheduled command as argv: node <repo>/bin/autopilot.mjs suite run <site> --report --scheduled --expect-hash <h>. */
export function runArgv(site: string, hash: string, node = process.execPath, repo = REPO_ROOT, P: typeof path.posix = path): string[] {
  return [node, P.join(repo, 'bin', 'autopilot.mjs'), 'suite', 'run', site, '--report', '--scheduled', '--expect-hash', hash];
}

/** cmd.exe quoting for one argument we built ourselves (paths, a domain, a hex hash). Refuses characters cmd treats specially. */
function cmdSafe(a: string): string {
  if (/["%!^&|<>\r\n]/.test(a)) throw new SuiteError(`cannot schedule: unsupported character in ${a}`);
  return a;
}
const cmdQuote = (a: string) => `"${cmdSafe(a)}"`;
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function planSchedule(site: string, time: string, hash: string, o: { platform?: NodeJS.Platform; home?: string; node?: string; repo?: string; userHome?: string } = {}): Plan {
  if (!isSite(site)) throw new SuiteError(`not a domain: ${site}`);
  if (!/^[0-9a-f]{8,64}$/.test(hash)) throw new SuiteError('bad suite hash');
  const { h, m } = parseTime(time);
  const platform = (o.platform ?? process.platform) as Plan['platform'];
  const home = o.home ?? paths.home;
  const P = platform === 'win32' ? path.win32 : path.posix;
  const dir = P.join(home, 'suites');
  const log = P.join(dir, `${site}.log`);
  const argv = runArgv(site, hash, o.node, o.repo, P);
  const hhmm = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  if (platform === 'win32') {
    const script = P.join(dir, `run-${site}.cmd`);
    const body = [
      '@echo off',
      'chcp 65001 >nul',
      'rem Autopilot nightly suite (written by `autopilot suite schedule`; remove with `autopilot suite unschedule`).',
      `set "AUTOPILOT_HOME=${cmdSafe(home)}"`,
      'set "AUTOPILOT_NO_OPEN=1"',
      `cd /d ${cmdQuote(o.repo ?? REPO_ROOT)}`,
      `${argv.map(cmdQuote).join(' ')} >> ${cmdQuote(log)} 2>&1`,
      '',
    ].join('\r\n');
    return {
      platform, name: taskName(site), files: { [script]: body }, log, runs: argv,
      // current user, only when logged on (the browser needs the user's session), normal rights
      commands: [['schtasks', '/Create', '/TN', taskName(site), '/TR', `"${script}"`, '/SC', 'DAILY', '/ST', hhmm, '/RL', 'LIMITED', '/F']],
    };
  }
  if (platform === 'darwin') {
    const plist = P.join(o.userHome ?? os.homedir(), 'Library', 'LaunchAgents', `${launchLabel(site)}.plist`);
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(launchLabel(site))}</string>
  <key>ProgramArguments</key><array>${argv.map((a) => `<string>${xml(a)}</string>`).join('')}</array>
  <key>WorkingDirectory</key><string>${xml(o.repo ?? REPO_ROOT)}</string>
  <key>EnvironmentVariables</key><dict><key>AUTOPILOT_HOME</key><string>${xml(home)}</string><key>AUTOPILOT_NO_OPEN</key><string>1</string></dict>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>${h}</integer><key>Minute</key><integer>${m}</integer></dict>
  <key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
    return { platform, name: launchLabel(site), files: { [plist]: body }, log, runs: argv, commands: [['launchctl', 'unload', plist], ['launchctl', 'load', plist]] };
  }
  const line = `${m} ${h} * * * cd ${sh(o.repo ?? REPO_ROOT)} && AUTOPILOT_HOME=${sh(home)} AUTOPILOT_NO_OPEN=1 ${argv.map(sh).join(' ')} >> ${sh(log)} 2>&1 ${CRON_MARK(site)}`;
  return { platform: 'linux', name: CRON_MARK(site), files: {}, log, runs: argv, commands: [['crontab', '-'], [line]] };
}

function run(argv: string[], input?: string): { ok: boolean; out: string } {
  const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', windowsHide: true, ...(input !== undefined ? { input } : {}) });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}`.trim() };
}

/** The user's crontab: '' when they have none; throws on any other error (never overwrite a crontab we couldn't read). */
function crontab(): string {
  const r = spawnSync('crontab', ['-l'], { encoding: 'utf8' });
  if (r.status === 0) return r.stdout ?? '';
  if (/no crontab/i.test(r.stderr ?? '')) return '';
  throw new SuiteError(`could not read your crontab: ${r.stderr || r.error?.message || r.status}`);
}
const withoutSite = (tab: string, site: string) => tab.split('\n').filter((l) => l.trim() && !l.endsWith(CRON_MARK(site))).join('\n');

export function applySchedule(plan: Plan): { ok: boolean; out: string } {
  for (const [f, body] of Object.entries(plan.files)) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); }
  if (plan.platform === 'linux') {
    const site = plan.name.replace('# autopilot-suite ', '');
    return run(['crontab', '-'], `${withoutSite(crontab(), site)}\n${plan.commands[1][0]}\n`);
  }
  let last = { ok: true, out: '' };
  for (const c of plan.commands) {
    last = run(c);
    if (!last.ok && !(c[0] === 'launchctl' && c[1] === 'unload')) return last;
  }
  return last;
}

export function unschedule(site: string, o: { platform?: NodeJS.Platform; home?: string } = {}): { ok: boolean; out: string; removed: string[] } {
  if (!isSite(site)) throw new SuiteError(`not a domain: ${site}`);
  const platform = o.platform ?? process.platform;
  const home = o.home ?? paths.home;
  const removed: string[] = [];
  if (platform === 'win32') {
    const r = run(['schtasks', '/Delete', '/TN', taskName(site), '/F']);
    const script = path.join(home, 'suites', `run-${site}.cmd`);
    if (fs.existsSync(script)) { fs.rmSync(script, { force: true }); removed.push(script); }
    return { ...r, removed };
  }
  if (platform === 'darwin') {
    const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${launchLabel(site)}.plist`);
    const r = run(['launchctl', 'unload', plist]);
    if (fs.existsSync(plist)) { fs.rmSync(plist, { force: true }); removed.push(plist); }
    return { ok: true, out: r.out, removed };
  }
  const r = run(['crontab', '-'], `${withoutSite(crontab(), site)}\n`);
  return { ...r, removed };
}

/** Is a nightly run installed for this site? (best effort, for `suite list` and the cockpit) */
export function scheduled(site: string, o: { platform?: NodeJS.Platform; home?: string } = {}): boolean {
  const platform = o.platform ?? process.platform;
  if (platform === 'win32') return fs.existsSync(path.join(o.home ?? paths.home, 'suites', `run-${site}.cmd`));
  if (platform === 'darwin') return fs.existsSync(path.join(os.homedir(), 'Library', 'LaunchAgents', `${launchLabel(site)}.plist`));
  try { return crontab().split('\n').some((l) => l.endsWith(CRON_MARK(site))); } catch { return false; }
}
