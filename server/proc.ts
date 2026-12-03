// P2 C1: process identity. Every daemon is started with `--autopilot-home-id=<id>` (a hash of its home, no spaces or
// quotes, so it survives Windows/ps command-line quoting). Code that stops or kills a daemon first proves, from the
// process's command line, that it is the daemon of THIS home: never another user's/home's daemon, never a reused pid.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';

export function homeId(home: string): string {
  return createHash('sha256').update(path.resolve(home).replace(/[\\/]+$/, '').toLowerCase()).digest('hex').slice(0, 16);
}
export const homeIdArg = (home: string) => `--autopilot-home-id=${homeId(home)}`;

/** True only if `cmd` is an Autopilot daemon started for `home`. */
export function isDaemonOf(cmd: string | null, home: string): boolean {
  if (!cmd || !/server[\\/](index|main)\.ts/.test(cmd)) return false;
  const m = /--autopilot-home-id=([a-f0-9]{16})\b/.exec(cmd);
  return !!m && m[1] === homeId(home);
}

/** Command line of a process, or null if unknown (no such process, or not allowed to read it). */
export function commandLineOf(pid: number): Promise<string | null> {
  const run = (cmd: string, args: string[]) => new Promise<string>((resolve) =>
    execFile(cmd, args, { windowsHide: true, timeout: 15_000 }, (_e, out) => resolve(String(out ?? ''))));
  const p = Math.trunc(pid);
  if (!(p > 0)) return Promise.resolve(null);
  return (process.platform === 'win32'
    ? run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${p}").CommandLine`])
    : run('ps', ['-ww', '-o', 'args=', '-p', String(p)])).then((o) => o.trim() || null);
}

export const pidAlive = (pid: number) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};
