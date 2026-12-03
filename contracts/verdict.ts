// P2 E1: three-valued results. Used by `autopilot verify`, site suites and evals.
// "cannot-tell" is a real answer, never a pass: it means the run could not decide (infra trouble, a gate stopped it, a
// pass that rests only on the model's own report, a flaky step). It is never retried automatically when a write may
// have happened: re-read the page or inbox first.

/** A test's verdict. For a write, pass = done and fail = failed. */
export type Verdict3 = 'pass' | 'fail' | 'cannot-tell';

/** Did a write (submit, create, delete, pay) take effect? */
export type WriteOutcome = 'done' | 'failed' | 'cannot-tell';

export type Verdict3Counts = Record<Verdict3, number>;

export const VERDICTS: Verdict3[] = ['pass', 'fail', 'cannot-tell'];

/** Only an explicit pass counts as a pass. */
export const countsAsPass = (v: Verdict3) => v === 'pass';

export function countVerdicts(rows: { verdict?: Verdict3 }[]): Verdict3Counts {
  const c: Verdict3Counts = { pass: 0, fail: 0, 'cannot-tell': 0 };
  for (const r of rows) if (r.verdict) c[r.verdict]++;
  return c;
}

/** The write outcome as a test verdict (done -> pass, failed -> fail). */
export const verdictOfWrite = (w: WriteOutcome): Verdict3 => (w === 'done' ? 'pass' : w === 'failed' ? 'fail' : 'cannot-tell');

/** A site-suite flow status (server/suites/checks.ts FlowStatus) as a verdict, with the reason when it is not a pass. */
export function verdictOfSuiteStatus(r: { status: 'pass' | 'fail' | 'blocked' | 'skipped' | 'error'; unverified?: boolean; expect?: 'pass' | 'blocked'; note?: string }):
  { verdict: Verdict3; why?: string } {
  switch (r.status) {
    case 'pass': return r.unverified ? { verdict: 'cannot-tell', why: 'the pass rests on the operator report only (no code check backed it)' } : { verdict: 'pass' };
    case 'fail': return { verdict: 'fail', ...(r.note ? { why: r.note } : {}) };
    // a declared human-only stop (expect: blocked) is the flow's expected result; an unexpected one cannot be decided
    case 'blocked': return r.expect === 'blocked' ? { verdict: 'pass', why: `stopped at the expected human-only step${r.note ? `: ${r.note}` : ''}` }
      : { verdict: 'cannot-tell', why: `stopped at a human-only step${r.note ? `: ${r.note}` : ''}` };
    case 'error': return { verdict: 'cannot-tell', why: `could not run: ${r.note ?? 'infrastructure error'}` };
    case 'skipped': return { verdict: 'cannot-tell', why: `not run: ${r.note ?? 'skipped'}` };
  }
}
