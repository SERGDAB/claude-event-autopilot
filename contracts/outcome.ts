// One line of runs/outcomes.jsonl per finished task (Phase 0 contract; B4 writes it from the bus). P2.

export type OutcomeRow = {
  taskId: string;
  /** Who started it: 'claude_code' | 'user' | 'mcp' | 'eval' */
  source: string;
  /** 'delegated' | 'scenario' | 'hands' ... */
  kind: string;
  intent?: string;
  domains: string[];
  /** Code-checked success (task done and, for evals, the check passed). */
  ok: boolean;
  /** Wall time of the task, needs_user time included. */
  ms: number;
  /** Assistant messages in the task's session. */
  modelCalls: number;
  costUsd?: number;
  /** Questions/approvals the user was asked (text only, no secrets). */
  questions: string[];
  /** Set when a learned flow was used. */
  flow?: { id: string; version: number; replayed: boolean; repaired: boolean };
  /** The user's thumbs up/down on the result. */
  verdict?: 'up' | 'down';
  /** True for eval-harness runs (kept out of user stats). */
  eval?: boolean;
};
