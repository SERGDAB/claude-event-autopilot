// capture_secret / store_secret: the server writes secrets to <project>/.env*; values never reach the model.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Redactor } from './types.js';
import { paths } from './config.js';
import { keyPrefix } from './redact.js';

type Result = { ok: boolean; message: string };
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function within(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Resolve and validate a .env* target inside the project (or home). Returns the absolute path or an error. */
function resolveTarget(target: string, projectDir?: string): { file: string; root: string } | { error: string } {
  const rootRaw = path.resolve(projectDir ?? paths.home);
  let root: string;
  try { root = fs.realpathSync(rootRaw); } catch { return { error: `project dir ${rootRaw} does not exist` }; }
  const abs = path.resolve(root, target);
  const base = path.basename(abs);
  if (!base.startsWith('.env')) return { error: `target must be a .env* file (got ${base})` };
  let parent: string;
  try { parent = fs.realpathSync(path.dirname(abs)); } catch { return { error: `target directory does not exist` }; }
  if (!within(root, parent)) return { error: `target must be inside ${root}` };
  const file = path.join(parent, base);
  try {
    if (fs.lstatSync(file).isSymbolicLink()) return { error: 'target is a symlink; refusing to write' };
  } catch { /* does not exist yet */ }
  return { file, root };
}

function formatValue(v: string): string {
  return /^[A-Za-z0-9_\-.\/:+=@]*$/.test(v) ? v : JSON.stringify(v);
}

function upsertEnv(file: string, name: string, value: string) {
  const line = `${name}=${formatValue(value)}`;
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* new file */ }
  const lines = text.length ? text.replace(/\n$/, '').split('\n') : [];
  const re = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
  const idx = lines.findIndex((l) => re.test(l));
  if (idx >= 0) lines[idx] = line; else lines.push(line);
  fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function ensureGitignore(root: string) {
  const gi = path.join(root, '.gitignore');
  let text = '';
  try { text = fs.readFileSync(gi, 'utf8'); } catch { /* absent */ }
  if (text.split(/\r?\n/).some((l) => l.trim() === '.env*')) return;
  const sep = text.length && !text.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(gi, text + sep + '.env*\n');
}

function summary(name: string, value: string, prefix: string) {
  return `stored ${name} (${prefix}••••${value.slice(-4)})`;
}

function write(name: string, value: string, target: string, projectDir: string | undefined, redactor: Redactor, prefix: string): Result {
  const t = resolveTarget(target, projectDir);
  if ('error' in t) return { ok: false, message: t.error };
  redactor.add(value);
  try {
    upsertEnv(t.file, name, value);
    ensureGitignore(t.root);
  } catch (e) {
    return { ok: false, message: `write failed: ${redactor.redact(String((e as Error).message))}` };
  }
  return { ok: true, message: summary(name, value, prefix) };
}

export async function storeSecret(
  args: { name: string; value: string; target: string },
  opts: { projectDir?: string; redactor: Redactor },
): Promise<Result> {
  const { name, value, target } = args;
  if (!NAME_RE.test(name)) return { ok: false, message: `invalid variable name` };
  if (typeof value !== 'string' || !value || /[\r\n]/.test(value)) return { ok: false, message: 'invalid value (empty or multi-line)' };
  return write(name, value, target, opts.projectDir, opts.redactor, keyPrefix(value));
}

export async function captureSecret(
  args: { name: string; command: string; target: string; expectPrefix: string },
  opts: { projectDir?: string; redactor: Redactor; signal?: AbortSignal },
): Promise<Result> {
  const { name, command, target, expectPrefix } = args;
  const { redactor } = opts;
  if (!NAME_RE.test(name)) return { ok: false, message: 'invalid variable name' };
  if (!expectPrefix) return { ok: false, message: 'expect_prefix is required' };
  // validate the target before running anything
  const pre = resolveTarget(target, opts.projectDir);
  if ('error' in pre) return { ok: false, message: pre.error };
  if (opts.signal?.aborted) return { ok: false, message: 'cancelled' };

  const esc = expectPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tokenRe = new RegExp(`(?<![A-Za-z0-9_\\-])${esc}[A-Za-z0-9_\\-]*`);
  // while streaming, only accept a token that is followed by a non-token char (not cut at a chunk boundary)
  const tokenReClosed = new RegExp(`(?<![A-Za-z0-9_\\-])${esc}[A-Za-z0-9_\\-]*(?=[^A-Za-z0-9_\\-])`);

  const found = await new Promise<{ value?: string; code: number | null; signal: string | null; stderr: string; error?: string }>((resolve) => {
    let stdout = '';
    let stderr = '';
    let value: string | undefined;
    let done = false;
    const child = spawn(command, {
      shell: true,
      cwd: pre.root,
      env: process.env,
      timeout: 60_000,
      signal: opts.signal,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const finish = (r: { code: number | null; signal: string | null; error?: string }) => {
      if (done) return;
      done = true;
      if (!value) {
        const m = tokenRe.exec(stdout);
        if (m && m[0].length > expectPrefix.length) value = m[0];
      }
      stdout = '';
      resolve({ value, stderr, ...r });
    };
    child.stdout!.on('data', (d: Buffer) => {
      if (value) return;
      stdout += d.toString('utf8');
      if (stdout.length > 1_000_000) stdout = stdout.slice(-500_000);
      const m = tokenReClosed.exec(stdout);
      if (m && m[0].length > expectPrefix.length) {
        value = m[0];
        stdout = '';
        child.kill('SIGTERM'); // long-running commands (e.g. `stripe listen`) stop once the value is seen
        finish({ code: 0, signal: null });
      }
    });
    child.stderr!.on('data', (d: Buffer) => { if (stderr.length < 4096) stderr += d.toString('utf8'); });
    child.on('error', (e) => finish({ code: null, signal: null, error: e.name === 'AbortError' ? 'cancelled' : e.message }));
    child.on('close', (code, sig) => finish({ code, signal: sig }));
  });

  if (found.value) return write(name, found.value, target, opts.projectDir, redactor, expectPrefix);

  const err = redactor.redact(found.stderr.slice(0, 200)).trim();
  const why = found.error
    ? found.error
    : found.code === 0
      ? `command exited 0 but printed no token starting with ${expectPrefix}`
      : `command failed with exit code ${found.code ?? `signal ${found.signal}`}`;
  return { ok: false, message: `capture_secret: ${why}${err ? `; stderr: ${err}` : ''}` };
}
