// Secret redaction: known values (registered via add) plus key-shaped strings by regex.
import type { Redactor } from './types.js';
import { scrubPans } from './pan.js'; // [checkout]

const MASK = '••••';
const MAX_LEN = 200 * 1024;

/** Leading "type" prefix of a key (e.g. sk_test_, whsec_, ghp_, AKIA), at most 8 chars. */
export function keyPrefix(value: string): string {
  const m =
    /^(?:[A-Za-z]{1,6}_(?:live_|test_)?|sk-(?:ant-|proj-)?|github_pat_|AKIA)/.exec(value);
  return m ? m[0].slice(0, 8) : '';
}

export function maskSecret(value: string): string {
  return keyPrefix(value) + MASK;
}

/** Key-shaped patterns masked even when the value was never registered. */
const PATTERNS: RegExp[] = [
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/g,
  /\bwhsec_[A-Za-z0-9+/=]{8,}/g,
  /\bre_(?=[A-Za-z0-9_]*\d)[A-Za-z0-9_]{16,}/g,
  /\bghp_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g,
];
const BEARER = /\bBearer\s+([A-Za-z0-9._~+/=-]{8,})/g;
const KV_LINE = /^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD)\s*=\s*)(["']?)([^\s"'][^\n"']*)\2[ \t]*$/gim;

/** Big base64 blobs (screenshots) are skipped: too costly to scan and never contain secrets as text. */
function looksLikeBase64Blob(s: string): boolean {
  if (s.startsWith('data:image/')) return true;
  if (s.length < 4096) return false;
  return /^[A-Za-z0-9+/=\r\n]+$/.test(s.slice(0, 2048));
}

export function createRedactor(): Redactor {
  const known = new Set<string>();
  let ordered: string[] = [];

  function redact(s: string): string {
    if (typeof s !== 'string' || s.length === 0) return s;
    if (s.length > MAX_LEN || looksLikeBase64Blob(s)) return s;
    let out = s;
    for (const v of ordered) if (out.includes(v)) out = out.split(v).join(maskSecret(v));
    for (const re of PATTERNS) out = out.replace(re, (m) => maskSecret(m));
    out = out.replace(BEARER, () => `Bearer ${MASK}`);
    out = scrubPans(out); // [checkout] card numbers, incl. ones typed by hand
    out = out.replace(KV_LINE, (line, head: string, _q: string, val: string) =>
      val.includes(MASK) ? line : `${head}${maskSecret(val)}`,
    );
    return out;
  }

  function redactValue<T>(v: T): T {
    if (typeof v === 'string') return redact(v) as unknown as T;
    if (Array.isArray(v)) return v.map((x) => redactValue(x)) as unknown as T;
    if (v && typeof v === 'object') {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) return v; // Buffers, Dates, etc.
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = redactValue(x);
      return out as T;
    }
    return v;
  }

  return {
    add(value: string) {
      if (typeof value !== 'string') return;
      const v = value.trim();
      if (v.length < 8 || known.has(v)) return;
      known.add(v);
      ordered = [...known].sort((a, b) => b.length - a.length);
    },
    redact,
    redactValue,
  };
}
