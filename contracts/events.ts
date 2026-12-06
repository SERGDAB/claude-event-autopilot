// Autopilot UI event contract. Owned by P1 (lead). Frozen: change only via P1.
// The cockpit state is events.reduce(reducer). Live mode feeds it from the WebSocket,
// replay mode from a .jsonl file (one UIEvent per line, optionally with a `ts` field).

export type StepState = 'pending' | 'active' | 'done' | 'blocked';
export type TaskState = 'queued' | 'running' | 'needs_user' | 'done' | 'failed' | 'cancelled';

export type Card = {
  id: string; title: string; subtitle?: string; price?: string; url?: string;
  imageUrl?: string; score?: number; badges?: string[]; actions?: { label: string; prompt: string }[];
};

/** A purchase the operator wants to make (request_purchase). Optional on 'approval' events. Added by P2 (checkout). */
export type Purchase = {
  merchant: string;                       // domain of the shop, e.g. "elkjop.no"
  items: { name: string; qty: number; price: number }[];
  shipping?: number;
  total: number;                          // what the shop will charge, incl. shipping and fees
  currency: string;                       // ISO code, e.g. "NOK"
  payment: 'card' | 'invoice' | 'vipps' | 'klarna' | 'paypal' | 'other';
  card?: string;                          // "Visa •••• 4242" when the wallet card will be used
  mode: 'handoff' | 'card' | 'autopay';   // payment mode in force for this purchase
  autoApproved?: boolean;                 // autopay within limits: shown as a receipt, no buttons
  limits?: { perPurchaseMax?: number; dailyMax?: number; spentToday?: number };
  firstOnSite?: boolean;                  // first purchase on this merchant
  needsCard?: boolean;                    // no wallet card stored yet (cockpit shows "No card saved yet")
};

/** One-time setup form (ask kind 'setup'): what is missing and the limits to prefill. Added by P2 (checkout). */
export type SetupNeed = 'name' | 'mobile' | 'card';
export type SetupAsk = { needs: SetupNeed[]; limits: { perPurchaseMax: number; dailyMax: number; currency: string } };

export type AskKind = 'question' | 'handoff' | 'payment' | 'bank_approval' | 'setup';

/** P2 (Phase 0): per-task numbers, optional on task_result. modelCalls = assistant messages of the task's session. */
export type TaskStats = { ms: number; modelCalls: number; costUsd?: number; replayed?: boolean; repaired?: boolean; /** P2 I3: the model the cost was spent on, and its routing role */ model?: string; modelRole?: string };

export type UIEventBase = // P2 F2: was UIEvent (UIEvent = this + the task envelope below)
  | { t: 'task_new'; id: string; source: 'claude_code' | 'user' | 'mcp' | 'eval'; kind: 'delegated' | 'scenario'; goal: string; projectDir?: string }
  | { t: 'task_state'; id: string; state: TaskState; note?: string }
  | { t: 'task_result'; id: string; summary: string; data?: unknown; ms: number; domains: string[]; stats?: TaskStats }
  | { t: 'ask'; id: string; taskId: string; question: string; kind?: AskKind; options?: string[]; setup?: SetupAsk }
  | { t: 'ask_resolved'; id: string }
  | { t: 'user_msg'; msgId: string; text: string; files?: string[] }
  | { t: 'text_delta'; msgId: string; text: string }
  | { t: 'text_done'; msgId: string }
  | { t: 'tool_start'; id: string; kind: 'browser' | 'file' | 'shell' | 'ui' | 'other'; label: string; domain?: string }
  | { t: 'tool_end'; id: string; ok: boolean; ms: number }
  | { t: 'frame'; jpegBase64: string; domain?: string }
  | { t: 'plan'; title: string; steps: { id: string; text: string; state: StepState }[] }
  | { t: 'step'; id: string; state: StepState; note?: string }
  | { t: 'rung'; domain: string; rung: 1 | 2 | 3 | 4 }
  | { t: 'cards'; id: string; title: string; items: Card[] }
  | { t: 'approval'; id: string; action: string; risk: 'low' | 'med' | 'high'; details: string; draft?: string; frame?: string; scope?: string[]; purchase?: Purchase }
  | { t: 'approval_resolved'; id: string; decision: 'approved' | 'edited' | 'denied' }
  | { t: 'playbook'; domain: string; isNew: boolean }
  | { t: 'status'; state: 'idle' | 'thinking' | 'working' | 'needs_you' }
  | { t: 'toast'; level: 'info' | 'warn' | 'error'; text: string }
  | { t: 'report'; taskId: string; verdict: 'pass' | 'partial' | 'blocked';
      steps: { text: string; result: 'pass' | 'fail' | 'handoff' | 'skipped'; note?: string; frame?: string }[] }
  // ----- P2 (Phase 0) additions; the cockpit may ignore them -----
  /** One browser action's evidence (full record on disk). id = tool_use id. noop: nothing observable changed. */
  | { t: 'evidence'; id: string; tool: string; urlBefore?: string; urlAfter?: string; snapHash?: string; noop: boolean; frameOrigin?: string; ms: number }
  /** Replay progress of a learned flow (contracts/flow.ts). step/of are 1-based counts. */
  | { t: 'replay'; taskId: string; flowId: string; version: number; state: 'start' | 'step' | 'repair' | 'done' | 'abandoned'; step?: number; of?: number }
  /** P2 T1: a browser download or a saved mail attachment (server/downloads.ts): saved for the task, cancelled (over the
   *  cap) or failed. name is the saved (safe) file name; host the site it came from; stamped with `task`. */
  | { t: 'download'; name: string; size: number; type: string; host: string; state: 'saved' | 'cancelled' | 'failed'; note?: string };

/** P2 F2: every event may name its task (several tasks run at once). Optional: old recordings and the cockpit work without it. */
export type UIEvent = UIEventBase & { task?: string };

/** A recorded event: what runs/<ts>.jsonl and fixtures contain, one per line. `ts` = ms since epoch. */
export type RecordedEvent = UIEvent & { ts: number };

export type ClientMsg =
  | { t: 'send'; text: string; files?: string[]; taskId?: string } // P2 F2: taskId = the task on screen
  | { t: 'stop'; taskId?: string } // P2 F2: without taskId: every running task
  | { t: 'scenario'; text: string; dryRun?: boolean }
  | { t: 'approve'; id: string; decision: 'approved' | 'edited' | 'denied'; finalText?: string; pin?: string } // P2: pin for purchases
  | { t: 'answer'; id: string; text: string }
  | { t: 'careful'; on: boolean };
