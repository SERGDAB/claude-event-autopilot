// Trajectory record v1 (C2 builds it, docs/DATA.md documents it). P2 M4.
// One JSON file per task: AUTOPILOT_HOME/data/trajectories/YYYY-MM/<taskId>.json. Local only.
// PRIVACY: values are placeholders only ({{profile.x}}, {{vault:site/field}}, {{card:label/field}}, {{task.x}},
// {{literal}}), never what was typed. Text fields are scrubbed (secrets, profile values, e-mails, phones, digit runs).

export const TRAJ_SCHEMA = 'ap.traj/1' as const;

export type TrajAction =
  | 'navigate' | 'click' | 'type' | 'select' | 'press' | 'scroll' | 'wait' | 'snapshot' | 'extract' | 'read_product'
  | 'request_purchase' | 'ask_user' | 'wait_for_human' | 'finish' | 'tool' | 'other';

export type TrajStep = {
  idx: number;
  /** ms since epoch */
  ts: number;
  /** Short tool name (click, type, navigate, finish_task, Bash, ...). */
  tool: string;
  action: TrajAction;
  /** model: the operator/brain; replay: a learned-flow step; human: during a hand-off (nothing observed). */
  source: 'model' | 'replay' | 'human';
  /** Where it acted: accessible role + name (scrubbed), and the model's element description (scrubbed). */
  target?: { role?: string; name?: string; element?: string; frame?: boolean };
  /** Placeholders only. Navigations: scrubbed origin + path. Keys: key names only. */
  value?: string | string[];
  /** What the page looked like after the action. Absent during human control and inside a payment window. */
  obs?: {
    url?: string;
    title?: string;
    titleHash?: string;
    snapHash?: string;
    /** Interactive elements after the action: "role: name" lines (scrubbed), capped. */
    excerpt?: string[];
    /** sha256 of the scrubbed snapshot in data/blobs (only with data.blobs=true). */
    blob?: string;
  };
  result: { ok: boolean; noop?: boolean; error?: string };
  /** runs/<taskId>/evidence.jsonl#<toolUseId> (B3) */
  evidence_ref?: string;
  ms?: number;
};

export type TrajApproval = {
  kind: 'question' | 'handoff' | 'payment' | 'bank_approval' | 'setup' | 'approval' | 'purchase';
  ts: number;
  decision: 'approved' | 'denied' | 'edited' | 'answered' | 'open';
  latency_ms?: number;
};

export type FailureCode =
  | 'wall' | 'login' | 'selector_drift' | 'sold_out' | 'price_over_cap' | 'injection_blocked' | 'timeout'
  | 'user_denied' | 'site_error' | 'model_error' | 'cancelled' | 'unknown';

export type TrajectoryRecord = {
  schema: typeof TRAJ_SCHEMA;
  run_id: string;
  started_at: string;
  ended_at?: string;
  /** running: written while the task runs (crash-safe); readers show an old running record as incomplete. */
  state: 'running' | 'ended';
  autopilot_version: string;
  /** sha256 (16 hex) of the operator rules in force (home CLAUDE.md), for rule-tuning attribution. */
  rules_hash?: string;
  mode: 'hands' | 'delegate';
  task: {
    /** Scrubbed goal (no raw goal is kept). */
    goal: string;
    intent: string;
    site?: string;
    source: string;
    kind: string;
    dry_run?: boolean;
  };
  steps: TrajStep[];
  approvals: TrajApproval[];
  flow?: { id: string; version: number; replayed: boolean; repaired: boolean };
  outcome?: {
    status: 'success' | 'fail' | 'aborted' | 'handed_off';
    failure?: { code: FailureCode; step_idx?: number; message?: string };
    note?: string;
    stats: { ms: number; model_calls?: number; tool_calls?: number; cost_usd?: number; steps: number; replayed?: boolean; repaired?: boolean };
    eval?: boolean;
  };
  labels: { user_rating: 1 | -1 | null };
  privacy: { redaction_version: number; share_ok: false; dropped: { human_steps: number; payment_steps: number }; card_check?: 'pattern_only' };
};
