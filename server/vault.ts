// Login vault: passwords, usernames and 2FA seeds in AUTOPILOT_HOME/.env.vault. The operator never sees a value.
// It writes a placeholder such as {{vault:nordic-mugs.localhost/password}} into a browser type/fill call; the gate
// swaps in the real value after approval, only on that site, and every tool result is scrubbed before the model reads it.
// P2 K1 (WAVE-IJL B1): encrypted at rest (AES-256-GCM, key bound to the OS user: DPAPI / keychain / .env.vault.key; see
// server/os-key.ts). A plain file from before K1 is encrypted on its first read and replaced atomically. Placeholders
// keep working without the PIN. This stops a casual `cat` and copies of the folder, not a program running as the user.
import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import { defaultOsKeystore, loadOsKey, newOsKey, withLockSync, type KeyRef } from './os-key.js';
import type { CanUseTool, HookCallbackMatcher, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { Redactor } from './types.js';
import { paths } from './config.js';

export const VAULT_FILE = () => path.join(paths.home, '.env.vault');
const PLACEHOLDER = /\{\{\s*vault:([a-z0-9.\-]+)\/([a-z0-9_\-]+)\s*\}\}/gi;

/** "nordic-mugs.localhost" + "password" -> NORDIC_MUGS_LOCALHOST__PASSWORD */
export function vaultKey(site: string, field: string): string {
  const slug = (s: string) => s.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  return `${slug(site)}__${slug(field)}`;
}

function parse(text: string): Map<string, { site: string; field: string; value: string }> {
  const out = new Map<string, { site: string; field: string; value: string }>();
  let site = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const tag = /^#\s*site:\s*(\S+)/.exec(line);
    if (tag) { site = tag[1]; continue; }
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Z0-9_]+)__([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[3];
    if (v.startsWith('"')) { try { v = JSON.parse(v); } catch { /* keep raw */ } }
    out.set(`${m[1]}__${m[2]}`, { site: site || m[1].toLowerCase(), field: m[2].toLowerCase(), value: v });
  }
  return out;
}

// ---------- P2 K1: encrypted file ----------

type Entries = Map<string, { site: string; field: string; value: string }>;
export const VAULT_KEY_FILE = () => path.join(paths.home, '.env.vault.key');
// the keychain item is per home (two AUTOPILOT_HOMEs never overwrite each other's key); the file names it (KeyRef.service)
const KEY_OPTS = () => ({ service: `autopilot-vault-key-${createHash('sha256').update(path.resolve(paths.home).toLowerCase()).digest('hex').slice(0, 12)}`, keyFile: VAULT_KEY_FILE() });
const VAULT_LOCK = () => path.join(paths.home, '.env.vault.lock');
let holding = false; // this process holds the vault lock (load() then never tries to take it again)
function vaultLocked<T>(fn: () => T): T { holding = true; try { return withLockSync(VAULT_LOCK(), fn); } finally { holding = false; } }
const MARK = 'AUTOPILOT-VAULT-V2 ';
type Sealed = KeyRef & { iv: string; tag: string; data: string };

function plainText(entries: Entries): string {
  const bySite = new Map<string, string[]>();
  for (const [k, e] of entries) {
    const lines = bySite.get(e.site) ?? [];
    lines.push(`${k}=${JSON.stringify(e.value)}`);
    bySite.set(e.site, lines);
  }
  return [...bySite].map(([site, lines]) => `# site: ${site}\n${lines.join('\n')}`).join('\n\n');
}

function sealedOf(text: string): Sealed | null {
  const line = text.split(/\r?\n/).find((l) => l.startsWith(MARK));
  if (!line) return null;
  try { return JSON.parse(line.slice(MARK.length)) as Sealed; } catch { throw new Error('the vault file is damaged'); }
}

function decrypt(s: Sealed, fresh = false): string {
  const d = createDecipheriv('aes-256-gcm', loadOsKey(s, KEY_OPTS(), fresh), Buffer.from(s.iv, 'base64'));
  d.setAuthTag(Buffer.from(s.tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(s.data, 'base64')), d.final()]).toString('utf8');
}

/** The key: the one the existing file names, else a new one (OS keystore, falling back to .env.vault.key). */
function keyFor(existing: Sealed | null): { key: Buffer; ref: KeyRef } {
  if (existing) return { key: loadOsKey(existing, KEY_OPTS()), ref: { keystore: existing.keystore, ...(existing.wrappedKey ? { wrappedKey: existing.wrappedKey } : {}) } };
  const ks = defaultOsKeystore();
  try { return newOsKey(ks, KEY_OPTS()); } catch (e) {
    if (ks === 'file') throw e;
    return newOsKey('file', KEY_OPTS());
  }
}

let cache: { mtimeMs: number; size: number; entries: Entries } | null = null;

function readText(): string | null { try { return fs.readFileSync(VAULT_FILE(), 'utf8'); } catch { return null; } }

function load(): Entries {
  let st: fs.Stats;
  try { st = fs.statSync(VAULT_FILE()); } catch { return parse(''); }
  if (cache && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.entries;
  const text = readText() ?? '';
  const sealed = sealedOf(text);
  let entries: Entries;
  if (sealed) entries = parse(decrypt(sealed));
  else {
    entries = parse(text);
    // a plain vault from before K1: encrypt it now (once); if that fails it keeps working and doctor says so
    if (entries.size && !holding) {
      try {
        withLockSync(VAULT_LOCK(), () => { if (!sealedOf(readText() ?? '')) saveUnlocked(entries); }); // another process may have done it
        return load();
      } catch { /* stays plain; doctor says so */ }
    }
  }
  cache = { mtimeMs: st.mtimeMs, size: st.size, entries };
  return entries;
}

function save(entries: Entries) {
  fs.mkdirSync(paths.home, { recursive: true });
  withLockSync(VAULT_LOCK(), () => saveUnlocked(entries));
}

function saveUnlocked(entries: Entries) {
  fs.mkdirSync(paths.home, { recursive: true });
  const text = readText();
  let existing: Sealed | null = null;
  try { existing = text ? sealedOf(text) : null; } catch { existing = null; }
  const { key, ref } = keyFor(existing);
  const body = plainText(entries);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(body, 'utf8'), c.final()]);
  const sealed: Sealed = { ...ref, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
  // checked before it replaces anything, with the key read back from the key store (not this process's cache)
  if (decrypt(sealed, true) !== body) throw new Error('the encrypted vault did not read back');
  const out = `# Autopilot vault (encrypted; the key is bound to your OS user). Manage it with: autopilot vault set|list|rm\n${MARK}${JSON.stringify(sealed)}\n`;
  const tmp = `${VAULT_FILE()}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, out); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, VAULT_FILE()); // atomic: the plain file is gone the moment the encrypted one is in place
  try { fs.chmodSync(VAULT_FILE(), 0o600); } catch { /* Windows */ }
  cache = null;
}

/** P2 K1 (doctor): is the vault file encrypted? null when there is no vault file. Reading migrates a plain one. */
export function vaultEncrypted(): { encrypted: boolean; keystore?: string; error?: string } | null {
  if (readText() === null) return null;
  let error: string | undefined;
  try { load(); } catch (e) { error = (e as Error).message.slice(0, 160); }
  const t = readText() ?? '';
  let s: Sealed | null = null;
  try { s = sealedOf(t); } catch { return { encrypted: true, keystore: 'damaged', ...(error ? { error } : {}) }; }
  if (s) return { encrypted: true, keystore: s.keystore, ...(error ? { error } : {}) };
  return { encrypted: parse(t).size === 0, ...(error ? { error } : {}) };
}

export function vaultSet(site: string, field: string, value: string) {
  if (!value || /[\r\n]/.test(value)) throw new Error('empty or multi-line value');
  load(); // moves a plain file first (takes the lock itself)
  vaultLocked(() => { // P2 K1: read-modify-write under the lock (no lost entry between processes)
    const e = new Map(load());
    e.set(vaultKey(site, field), { site: site.toLowerCase(), field: field.toLowerCase(), value });
    saveUnlocked(e);
  });
}

export function vaultRemove(site: string, field?: string): number {
  load();
  return vaultLocked(() => { // P2 K1: under the lock
    const e = new Map(load());
    let n = 0;
    for (const [k, v] of e) if (v.site === site.toLowerCase() && (!field || v.field === field.toLowerCase())) { e.delete(k); n++; }
    saveUnlocked(e);
    return n;
  });
}

/** [mailbox] One stored value, for server-side use only (mailbox login). Never return it to the model. */
export function vaultGet(site: string, field: string): string | undefined {
  return load().get(vaultKey(site, field))?.value;
}

/** Names only, never values. */
export function vaultList(site?: string): { site: string; field: string }[] {
  return [...load().values()].filter((e) => !site || e.site === site.toLowerCase()).map(({ site, field }) => ({ site, field }));
}

export function generatePassword(len = 20): string {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '!#%+-=?@_'];
  const all = sets.join('');
  const chars = sets.map((s) => s[randomInt(s.length)]);
  while (chars.length < len) chars.push(all[randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) { const j = randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}

/** RFC 6238 TOTP (SHA-1, 30 s, 6 digits) from a base32 seed, as authenticator apps use. */
export function totp(seedBase32: string, now = Date.now()): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = seedBase32.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const c of clean) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / 30)));
  const h = createHmac('sha1', key).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  const code = ((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
  return code;
}

/** A secret may be typed on its own site or a subdomain of it, nowhere else. */
function siteMatches(site: string, domain: string | undefined): boolean {
  if (!domain) return false;
  const s = site.toLowerCase().replace(/^www\./, '');
  const d = domain.toLowerCase().replace(/^www\./, '');
  return d === s || d.endsWith('.' + s);
}

/** Register every stored value with the redactor so it is masked in events, logs and tool results. */
export function registerVault(redactor: Redactor) {
  // [checkout] usernames/emails are not secret (they showed as •••• on approval cards); passwords and TOTP stay masked.
  // P2 T1: an identity's (buyer_username, buyer_email) neither; its password and mailbox_password stay masked.
  const plain = (f: string) => f === 'username' || f === 'email' || /_(username|email)$/.test(f);
  for (const e of load().values()) if (e.field !== 'totp' && !plain(e.field)) redactor.add(e.value);
}

function hasPlaceholder(v: unknown): boolean {
  if (typeof v === 'string') { PLACEHOLDER.lastIndex = 0; return PLACEHOLDER.test(v); }
  if (Array.isArray(v)) return v.some(hasPlaceholder);
  if (v && typeof v === 'object') return Object.values(v).some(hasPlaceholder);
  return false;
}

function substitute<T>(v: T, domain: string | undefined, errors: string[]): T {
  if (typeof v === 'string') {
    const entries = load();
    return v.replace(PLACEHOLDER, (_m, site: string, field: string) => {
      if (!siteMatches(site, domain)) { errors.push(`${site}/${field} can only be typed on ${site} (this page is ${domain ?? 'unknown'})`); return ''; }
      const f = field.toLowerCase();
      const seed = f === 'totp' || f === 'code' ? entries.get(vaultKey(site, 'totp')) : undefined;
      if (seed) return totp(seed.value);
      const e = entries.get(vaultKey(site, field));
      if (!e) { errors.push(`no ${field} stored for ${site}`); return ''; }
      return e.value;
    }) as unknown as T;
  }
  if (Array.isArray(v)) return v.map((x) => substitute(x, domain, errors)) as unknown as T;
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = substitute(x, domain, errors);
    return out as T;
  }
  return v;
}

const BROWSER_TOOL = /playwright|chrome/i;
const URL_KEYS = new Set(['url', 'href', 'path']);

function placeholderInUrl(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(placeholderInUrl);
  if (v && typeof v === 'object')
    return Object.entries(v).some(([k, x]) => (URL_KEYS.has(k) && hasPlaceholder(x)) || placeholderInUrl(x));
  return false;
}

/**
 * Wrap the permission gate: calls carrying vault placeholders go through the normal gate (approval cards show the
 * placeholder, never the value), then get the real value swapped in for the browser only.
 */
/**
 * P2 M4: the field each placeholder goes into, from the page itself (never the ref's shape: @playwright/mcp 0.0.86
 * prefixes top-page refs too, "f5e12", in a reused browser). Values go only into a field in the TOP frame whose own
 * URL is on the placeholder's site. A field that cannot be found or read is refused. Returns a deny message or null.
 * Blind mode (no Autopilot page: Claude in Chrome, browser not started) keeps the page-domain rule alone.
 */
async function vaultFieldProblem(taskId: string | undefined, tool: string, input: Record<string, unknown>): Promise<string | null> {
  const { typedFieldFrames } = await import('./page-truth.js');
  const t = await typedFieldFrames(taskId, tool, input, hasPlaceholder);
  if (t.state === 'blind') return null;
  if (t.state === 'unresolved') return `Vault: the field could not be checked on the page (${t.why}), so nothing was typed. Take a fresh snapshot and type into the field by its ref.`;
  for (const f of t.fields) {
    const sites = [...f.text.matchAll(new RegExp(PLACEHOLDER.source, 'gi'))].map((m) => m[1]); // a fresh regex: PLACEHOLDER's lastIndex is shared state
    if (!sites.length) return 'Vault: the placeholder could not be read; nothing was typed.';
    for (const fr of f.frames) {
      if (!fr.inTop) return 'Vault: vault values are typed only into fields of the page itself, not into embedded frames (their site cannot be trusted). Use ask_user (or browser_handoff) so the user logs in there.';
      let host = '';
      try { host = new URL(fr.frameUrl).hostname; } catch { /* not a URL */ }
      const bad = sites.find((s) => !siteMatches(s, host));
      if (bad) return `Vault: ${bad} values can only be typed on ${bad} (this field is on ${host || 'an unknown page'}).`;
    }
  }
  return null;
}

export function withVault(gate: CanUseTool, getDomain: () => string | string[] | undefined, getTaskId?: () => string | undefined): CanUseTool { // P2 G1: or every known domain; P2 M4: + task id (page truth)
  return async (tool, input, opts) => {
    // The vault file is never opened in the browser either (file:// URLs).
    if (BROWSER_TOOL.test(tool) && JSON.stringify(input).includes('.env.vault'))
      return { behavior: 'deny', message: 'The vault cannot be opened. Use {{vault:<site>/<field>}} placeholders when typing.' } as PermissionResult;
    if (!hasPlaceholder(input)) return gate(tool, input, opts);
    // P2 E2 (A6): a playbook may mention placeholders (RULES.md); playbook_save stores them as text, nothing is
    // substituted. Only its markdown may carry them.
    if (tool === 'mcp__autopilot__playbook_save' && !hasPlaceholder({ ...input, markdown: '' })) return gate(tool, input, opts);
    if (!BROWSER_TOOL.test(tool))
      return { behavior: 'deny', message: 'Vault placeholders can only be typed into the browser, never into files, commands or other tools.' } as PermissionResult;
    if (placeholderInUrl(input))
      return { behavior: 'deny', message: 'Vault placeholders cannot go into URLs. Type them into the field on the page instead.' } as PermissionResult;
    const early = await vaultFieldProblem(getTaskId?.(), tool, input); // P2 M4: before the gate too (no approval for a doomed call)
    if (early) return { behavior: 'deny', message: early } as PermissionResult;
    const res = await gate(tool, input, opts);
    if (!res || res.behavior !== 'allow') return res;
    const errors: string[] = [];
    // P2 G1 (B1): with several known domains (the page the browser reports and the last navigation), the value is
    // typed only when its site matches every one of them: after a redirect to another host the two disagree -> denied.
    const d = getDomain();
    const doms = Array.isArray(d) ? [...new Set(d.filter(Boolean))] : [d];
    const filled = substitute(res.updatedInput ?? input, doms[0], errors);
    for (const other of doms.slice(1)) substitute(res.updatedInput ?? input, other, errors);
    const d0 = doms[0];
    if (errors.length && d0 && doms.length > 1 && !doms.every((x) => !!x && (siteMatches(x, d0) || siteMatches(d0, x))))
      return { behavior: 'deny', message: `Vault: Autopilot sees two different sites for this page (${doms.join(' and ')}): a link or redirect may have changed the site. Vault values are typed only when both agree: if this is the right login page, open its URL with the navigate tool, then type again; otherwise go back.` } as PermissionResult;
    if (errors.length) return { behavior: 'deny', message: `Vault: ${[...new Set(errors)].join('; ')}. Use vault_list, or ask_user to hand off.` } as PermissionResult;
    const where = await vaultFieldProblem(getTaskId?.(), tool, (res.updatedInput ?? input) as Record<string, unknown>); // P2 M4: the field's real frame
    if (where) return { behavior: 'deny', message: where } as PermissionResult;
    return { ...res, behavior: 'allow', updatedInput: filled };
  };
}

/** PostToolUse hook: scrub vault values (and the TOTP code just typed) from tool results before the model reads them. */
export function vaultScrubHook(redactor: Redactor): HookCallbackMatcher {
  return {
    hooks: [async (input) => {
      const i = input as { tool_name?: string; tool_response?: unknown };
      if (!BROWSER_TOOL.test(i.tool_name ?? '')) return {};
      registerVault(redactor);
      let out = redactor.redactValue(i.tool_response);
      // TOTP codes are short; mask current/previous codes explicitly.
      for (const e of load().values()) {
        if (e.field !== 'totp') continue;
        for (const t of [Date.now(), Date.now() - 30_000]) {
          const c = totp(e.value, t);
          out = JSON.parse(JSON.stringify(out).split(c).join('••••••'));
        }
      }
      if (JSON.stringify(out) === JSON.stringify(i.tool_response)) return {};
      return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedMCPToolOutput: out } };
    }],
  };
}
