// C3: site suites. The suite file (AUTOPILOT_HOME/suites/<site>.json) is the user's own list of flows to test on their
// own site, every night, as a real person would. JSON (valid YAML 1.2 too): no YAML dependency.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { paths } from '../config.js';

export const SUITE_VERSION = 1;
const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** A regex given as a string in the suite file; checked to compile. */
const Pattern = z.string().min(1).max(300).refine((s) => { try { new RegExp(s, 'i'); return true; } catch { return false; } }, 'not a valid regular expression');

export const CheckSchema = z.discriminatedUnion('kind', [
  /** Some (or the last) URL the browser reached during the flow matches (code: browser evidence). */
  z.object({ kind: z.literal('url'), pattern: Pattern, last: z.boolean().optional() }),
  /** No URL the browser reached matches (code). */
  z.object({ kind: z.literal('urlNever'), pattern: Pattern }),
  /** A mail arrived in the site's Autopilot inbox during the flow (code: the mail provider). */
  z.object({ kind: z.literal('inbox'), subject: z.string().max(200).optional(), from: z.string().max(200).optional() }),
  /** The vault holds these fields for the site after the flow (code). */
  z.object({ kind: z.literal('vault'), fields: z.array(z.string().regex(/^[a-z0-9_-]+$/i)).min(1) }),
  /** A report step whose text matches had this result (reported by the operator). */
  z.object({ kind: z.literal('step'), match: Pattern, result: z.enum(['pass', 'fail', 'handoff', 'skipped']) }),
  /** A finish_task data field (dot path) matches (reported). */
  z.object({ kind: z.literal('data'), path: z.string().regex(/^[A-Za-z0-9_.]+$/), pattern: Pattern }),
]);
export type SuiteCheck = z.infer<typeof CheckSchema>;

export const HumanOnlySchema = z.object({
  id: z.string().regex(ID),
  /** Text the page shows when the human-only step is reached (matched against the blocked step's note and summary). */
  pattern: Pattern,
  /** Optional code-side anchor: the last URL the browser was on must match (evidence). */
  atUrl: Pattern.optional(),
  note: z.string().max(200),
});

export const FlowSchema = z.object({
  id: z.string().regex(ID, 'flow ids: lowercase letters, digits and dashes'),
  title: z.string().min(1).max(100),
  /** What to do, step by step, and what counts as passing. The operator gets this plus fixed safety lines. */
  goal: z.string().min(1).max(4000),
  /** Flows that must pass earlier in the same run. */
  needs: z.array(z.string().regex(ID)).default([]),
  /** "account": the vault must hold <site>/username and password when the flow starts. */
  requires: z.array(z.enum(['account'])).default([]),
  /** Sign-up: runs only when the vault has no account for the site (unless the suite's account mode is fresh-local). */
  createsAccount: z.boolean().default(false),
  /** Creates things on the site (listings, posts): never retried, and refused while leftovers from earlier runs exist. */
  createsData: z.boolean().default(false),
  /** Goal-scoped permission for state-changing steps on the site (TaskSpec.allowSites). false = read-only flow. */
  allowSite: z.boolean().default(false),
  /** "blocked": a known human-only step is expected to stop this flow (counts as OK, not a failure). */
  expect: z.enum(['pass', 'blocked']).default('pass'),
  /** Which of the suite's humanOnly entries may block this flow. */
  humanOnly: z.array(z.string().regex(ID)).default([]),
  checks: z.array(CheckSchema).default([]),
  /** Run after the flow when it created something (data.created) or always. */
  cleanup: z.object({ when: z.enum(['created', 'always']), goal: z.string().min(1).max(2000) }).optional(),
  timeoutMin: z.number().min(1).max(60).default(10),
  /** Retry once on fail/error (default: true unless the flow creates an account or data). */
  retry: z.boolean().optional(),
  enabled: z.boolean().default(true),
});
export type SuiteFlow = z.infer<typeof FlowSchema>;

export const SuiteSchema = z.object({
  $comment: z.unknown().optional(),
  version: z.literal(SUITE_VERSION),
  site: z.string().regex(DOMAIN, 'site must be a domain, e.g. example.com'),
  startUrl: z.string().url(),
  /** Notes every flow gets (language, where things are). */
  context: z.string().max(2000).default(''),
  /** Every title or name the suite creates starts with this. */
  testDataPrefix: z.string().min(2).max(20).default('TEST –'),
  /** reuse: one account per site, kept in the vault and reused. fresh-local: sign up every run (only *.localhost). */
  account: z.enum(['reuse', 'fresh-local']).default('reuse'),
  /** Hosts besides the site (and its subdomains) the browser may reach, e.g. a login provider. */
  allowedHosts: z.array(z.string().regex(DOMAIN)).default([]),
  /** P2 H1: flows may place test orders on the start URL's origin (needs `autopilot orders allow <origin>`, PIN). */
  orders: z.boolean().optional(),
  /** P2 I1: lean sessions walk a statement ledger with edge probes (server/suites/ledger.ts); off unless set. */
  ledger: z.boolean().optional(),
  humanOnly: z.array(HumanOnlySchema).default([]),
  fixtures: z.array(z.object({ id: z.string().regex(ID), kind: z.literal('image'), label: z.string().min(1).max(8).default('TEST') })).default([]),
  flows: z.array(FlowSchema).min(1),
}).superRefine((s, ctx) => {
  const ids = new Set<string>();
  for (const f of s.flows) {
    if (ids.has(f.id)) ctx.addIssue({ code: 'custom', message: `duplicate flow id ${f.id}`, path: ['flows'] });
    ids.add(f.id);
  }
  const human = new Set(s.humanOnly.map((h) => h.id));
  const fixtures = new Set(s.fixtures.map((x) => x.id));
  for (const f of s.flows) {
    for (const n of f.needs) if (!ids.has(n)) ctx.addIssue({ code: 'custom', message: `flow ${f.id} needs unknown flow ${n}`, path: ['flows'] });
    for (const h of f.humanOnly) if (!human.has(h)) ctx.addIssue({ code: 'custom', message: `flow ${f.id}: unknown humanOnly ${h}`, path: ['flows'] });
    if (f.expect === 'blocked' && !f.humanOnly.length) ctx.addIssue({ code: 'custom', message: `flow ${f.id} expects blocked but names no humanOnly entry`, path: ['flows'] });
    for (const m of (f.goal + (f.cleanup?.goal ?? '')).matchAll(/\{fixture:([a-z0-9-]+)\}/g))
      if (!fixtures.has(m[1])) ctx.addIssue({ code: 'custom', message: `flow ${f.id} uses unknown fixture ${m[1]}`, path: ['flows'] });
    if ((f.createsAccount || f.createsData || f.cleanup) && !f.allowSite)
      ctx.addIssue({ code: 'custom', message: `flow ${f.id} changes state on the site, so it needs "allowSite": true`, path: ['flows'] });
  }
  if (s.account === 'fresh-local' && !/(^|\.)localhost$/.test(s.site))
    ctx.addIssue({ code: 'custom', message: 'account "fresh-local" is only allowed for *.localhost sites (never spam real sites with accounts)', path: ['account'] });
  if (s.flows.filter((f) => f.createsAccount).length > 1)
    ctx.addIssue({ code: 'custom', message: 'at most one flow may create an account', path: ['flows'] });
  try { orderFlows(s.flows); } catch (e) { ctx.addIssue({ code: 'custom', message: (e as Error).message, path: ['flows'] }); }
});
export type Suite = z.infer<typeof SuiteSchema>;

export const isSite = (s: string) => DOMAIN.test(s);
export const SUITES_DIR = () => path.join(paths.home, 'suites');
export const suiteFile = (site: string) => path.join(SUITES_DIR(), `${site}.json`);

/** Dependency order (stable: file order among independent flows). Throws on a cycle. */
export function orderFlows<T extends { id: string; needs: string[] }>(flows: T[]): T[] {
  const byId = new Map(flows.map((f) => [f.id, f]));
  const out: T[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (f: T, trail: string[]) => {
    const st = state.get(f.id);
    if (st === 'done') return;
    if (st === 'visiting') throw new Error(`flow dependency cycle: ${[...trail, f.id].join(' → ')}`);
    state.set(f.id, 'visiting');
    for (const n of f.needs) { const d = byId.get(n); if (d) visit(d, [...trail, f.id]); }
    state.set(f.id, 'done');
    out.push(f);
  };
  for (const f of flows) visit(f, []);
  return out;
}

export class SuiteError extends Error {}

/** Parse and validate suite text. Errors are one readable message. */
export function parseSuite(text: string, where = 'suite'): Suite {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) {
    throw new SuiteError(`${where} is not valid JSON (${(e as Error).message}). Suites are JSON files; a YAML file must be converted to JSON.`);
  }
  const r = SuiteSchema.safeParse(raw);
  if (!r.success) throw new SuiteError(`${where} is invalid: ${r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  return r.data;
}

/** The suite for a site from AUTOPILOT_HOME/suites (<site>.json, else .yml/.yaml holding JSON). */
export function loadSuite(site: string): { suite: Suite; file: string; text: string } {
  if (!isSite(site)) throw new SuiteError(`not a domain: ${site}`);
  for (const ext of ['.json', '.yml', '.yaml']) {
    const file = path.join(SUITES_DIR(), site + ext);
    let text: string;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const suite = parseSuite(text, file);
    if (suite.site !== site) throw new SuiteError(`${file} is for ${suite.site}, not ${site}`);
    return { suite, file, text };
  }
  throw new SuiteError(`No suite for ${site}. Create one with: autopilot suite init ${site}`);
}

export function listSuiteSites(): string[] {
  try {
    return [...new Set(fs.readdirSync(SUITES_DIR()).map((n) => /^(.+)\.(json|ya?ml)$/.exec(n)?.[1]).filter((s): s is string => !!s && isSite(s)))].sort();
  } catch { return []; }
}

/** Retry policy: never for flows that create accounts or data (a retry could create a duplicate). */
export const mayRetry = (f: SuiteFlow) => f.retry ?? !(f.createsAccount || f.createsData);
