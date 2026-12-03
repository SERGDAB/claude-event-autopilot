// P2 K1: OS-bound keys, synchronous (the login vault is read on hot sync paths). Windows: DPAPI for the current user
// (PowerShell, data on stdin, hex in and out so the code page cannot mangle it). macOS: the login keychain (`security`,
// the secret on stdin). Elsewhere, or when those fail: a 0600 key file next to the data, with a warning.
// What this protects: the data file alone (a backup, a copied folder, a `cat` in a shared terminal) is useless. What it
// does not: a program running as the same user can ask DPAPI / the keychain for the key just like Autopilot does.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

export const PS = ['-NoProfile', '-NonInteractive', '-Command'];
// Input/output are ASCII hex only, so the console code page cannot mangle them.
export const PS_PROTECT = '$i=[Console]::In.ReadToEnd().Trim(); $s=ConvertTo-SecureString -String $i -AsPlainText -Force; [Console]::Out.Write((ConvertFrom-SecureString -SecureString $s))';
export const PS_UNPROTECT = '$i=[Console]::In.ReadToEnd().Trim(); $s=ConvertTo-SecureString -String $i; $b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }';

/**
 * Q1: the environment for the Windows PowerShell 5.1 child. A parent started from PowerShell 7 (pwsh; also the GitHub
 * Windows runner) leaves PSModulePath pointing at pwsh's modules, and 5.1 then cannot load Microsoft.PowerShell.Security
 * (ConvertTo-SecureString not found). Without PSModulePath, 5.1 uses its own default module folders.
 */
export function psEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (k.toLowerCase() !== 'psmodulepath') out[k] = v;
  return out;
}

export type OsKeystore = 'dpapi' | 'keychain' | 'file';
/** `service`: the keychain item it lives in (per Autopilot home, so two homes never overwrite each other's key). */
export type KeyRef = { keystore: OsKeystore; wrappedKey?: string; service?: string };

/** AUTOPILOT_VAULT_KEYSTORE (or the wallet's AUTOPILOT_WALLET_KEYSTORE) forces one; the test runner uses the file. */
export function defaultOsKeystore(): OsKeystore {
  const forced = process.env.AUTOPILOT_VAULT_KEYSTORE ?? process.env.AUTOPILOT_WALLET_KEYSTORE;
  if (forced === 'file' || forced === 'dpapi' || forced === 'keychain') return forced;
  if (process.env.AUTOPILOT_TEST === '1') return 'file';
  if (process.platform === 'win32') return 'dpapi';
  if (process.platform === 'darwin') return 'keychain';
  return 'file';
}

const run = (cmd: string, args: string[], input: string) =>
  execFileSync(cmd, args, { input, encoding: 'utf8', windowsHide: true, timeout: 30_000, stdio: ['pipe', 'pipe', 'pipe'], ...(cmd === 'powershell' ? { env: psEnv() } : {}) }).trim(); // Q1: psEnv

const cache = new Map<string, Buffer>();

/** A new random 32-byte key stored in `ks`. `service` names the keychain item; `keyFile` is the file fallback. */
export function newOsKey(ks: OsKeystore, o: { service: string; keyFile: string }): { key: Buffer; ref: KeyRef } {
  const key = randomBytes(32);
  const hex = key.toString('hex');
  if (ks === 'dpapi') {
    const wrappedKey = run('powershell', [...PS, PS_PROTECT], hex);
    if (!/^[0-9a-f]+$/i.test(wrappedKey)) throw new Error('DPAPI did not return a protected key');
    cache.set(`dpapi:${wrappedKey}`, key);
    return { key, ref: { keystore: 'dpapi', wrappedKey } };
  }
  if (ks === 'keychain') {
    run('security', ['-i'], `add-generic-password -U -a autopilot -s ${o.service} -w ${hex}\n`);
    cache.set(`keychain:${o.service}`, key);
    return { key, ref: { keystore: 'keychain', service: o.service } };
  }
  fs.writeFileSync(o.keyFile, hex + '\n', { mode: 0o600 });
  try { fs.chmodSync(o.keyFile, 0o600); } catch { /* Windows */ }
  return { key, ref: { keystore: 'file' } };
}

/** `fresh`: skip the in-process cache (a write is checked against what another process would read). */
export function loadOsKey(ref: KeyRef, o: { service: string; keyFile: string }, fresh = false): Buffer {
  const service = ref.service ?? o.service;
  const ck = ref.keystore === 'dpapi' ? `dpapi:${ref.wrappedKey}` : ref.keystore === 'keychain' ? `keychain:${service}` : '';
  const hit = ck && !fresh ? cache.get(ck) : undefined;
  if (hit) return hit;
  let hex: string;
  if (ref.keystore === 'dpapi') hex = run('powershell', [...PS, PS_UNPROTECT], ref.wrappedKey ?? '');
  else if (ref.keystore === 'keychain') hex = run('security', ['find-generic-password', '-a', 'autopilot', '-s', service, '-w'], '');
  else hex = fs.readFileSync(o.keyFile, 'utf8').trim();
  const key = Buffer.from(hex, 'hex');
  if (key.length !== 32) throw new Error(`the ${ref.keystore} key could not be read (different user, or the key file is damaged)`);
  if (ck) cache.set(ck, key);
  return key;
}

/** A cross-process lock by lock file, for synchronous callers (the vault). Stale after 30 s. */
export function withLockSync<T>(file: string, fn: () => T): T {
  const t0 = Date.now();
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { fs.closeSync(fs.openSync(file, 'wx')); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(file).mtimeMs > 30_000) { fs.rmSync(file, { force: true }); continue; } } catch { continue; }
      if (Date.now() - t0 > 30_000) throw new Error(`busy: another Autopilot process holds ${file}`);
      Atomics.wait(nap, 0, 0, 50);
    }
  }
  try { return fn(); } finally { try { fs.rmSync(file, { force: true }); } catch { /* gone */ } }
}
