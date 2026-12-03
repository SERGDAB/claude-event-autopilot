// Lists the operator's learned files: playbooks, recipes and named actions under AUTOPILOT_HOME.
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './config.js';

export interface FileEntry { path: string; updatedAt: number }
export interface PlaybookEntry extends FileEntry { domain: string }
export interface RecipeEntry extends FileEntry { service: string }
export interface ActionEntry { name: string; params: string[]; description: string; readOnly: boolean }

function mdFiles(dir: string): { base: string; path: string; updatedAt: number }[] {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: { base: string; path: string; updatedAt: number }[] = [];
  for (const n of names) {
    if (!n.endsWith('.md')) continue;
    const p = path.join(dir, n);
    try {
      const st = fs.statSync(p);
      if (st.isFile()) out.push({ base: n.slice(0, -3), path: p, updatedAt: st.mtimeMs });
    } catch { /* skip */ }
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function listPlaybooks(): PlaybookEntry[] {
  return mdFiles(paths.playbooks).map((f) => ({ domain: f.base, path: f.path, updatedAt: f.updatedAt }));
}

export function listRecipes(): RecipeEntry[] {
  return mdFiles(paths.recipes).map((f) => ({ service: f.base, path: f.path, updatedAt: f.updatedAt }));
}

/** A site name is a single path segment (e.g. "cardshop" or "example.com"). */
export function safeSite(site: string): string | null {
  const s = site.trim();
  if (!s || s === '.' || s === '..' || /[/\\\0]/.test(s)) return null;
  return s;
}

export function listActions(site: string): ActionEntry[] {
  const s = safeSite(site);
  if (!s) return [];
  const out: ActionEntry[] = [];
  for (const f of mdFiles(path.join(paths.actions, s))) {
    try {
      const a = parseAction(fs.readFileSync(f.path, 'utf8'), f.base);
      if (a) out.push(a);
    } catch { /* ignore unreadable files */ }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

const unquote = (v: string) => v.trim().replace(/^(['"])(.*)\1$/, '$2');

/** Parses simple YAML-ish front matter: `name`, `params` (inline list, comma list or block list), `description`, `readOnly`. */
export function parseAction(text: string, fallbackName: string): ActionEntry | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text.replace(/^﻿/, ''));
  if (!m) return null;
  const fields: Record<string, string | string[]> = {};
  let listKey: string | null = null;
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const item = /^\s+-\s*(.*)$/.exec(line);
    if (item && listKey) {
      // block list item; "- name: x" form keeps just the name
      const v = unquote(item[1].replace(/^name:\s*/, ''));
      (fields[listKey] as string[]).push(v);
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) { listKey = null; continue; }
    const [, key, raw] = kv;
    const val = raw.trim();
    if (val === '') { fields[key] = []; listKey = key; continue; }
    listKey = null;
    if (val.startsWith('[') && val.endsWith(']'))
      fields[key] = val.slice(1, -1).split(',').map(unquote).filter(Boolean);
    else fields[key] = unquote(val);
  }
  const name = typeof fields.name === 'string' && fields.name ? fields.name : fallbackName;
  const p = fields.params;
  const params = Array.isArray(p) ? p : typeof p === 'string' && p ? p.split(',').map(unquote).filter(Boolean) : [];
  const description = typeof fields.description === 'string' ? fields.description : '';
  const ro = fields.readOnly ?? fields.read_only ?? fields.readonly;
  const readOnly = typeof ro === 'string' ? /^(true|yes|1)$/i.test(ro) : false;
  return { name, params, description, readOnly };
}
