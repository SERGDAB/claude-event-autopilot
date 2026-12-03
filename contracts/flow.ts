// Learned flows (Phase 0 contract; B2 builds the recorder/compiler/replay against it). P2.
// A flow is DATA: it can never unlock a gate. Replay runs every step through BrowserGuard, so approvals, dry runs,
// card hiding and the purchase gate still apply. Flows stay 'candidate' until verified (code-checked success plus a
// user thumbs-up or an eval pass).

/** One frame in the chain from the top page to the element's frame (top first). */
export type FrameRef = {
  /** scheme://host[:port] of the frame's document, e.g. "https://pay.example.com" */
  origin: string;
  title?: string;
  /** iframe name attribute, when it has one */
  name?: string;
};

/** Where an element is: frame chain + accessible role and name (no CSS, no XPath, no refs). */
export type Locator = {
  /** [] or [top] for the top page; [top, iframe, ...] for nested frames. */
  frames: FrameRef[];
  /** ARIA role, e.g. "button", "textbox", "link", "combobox" */
  role: string;
  /** Accessible name, e.g. "Place order" */
  name: string;
  /** Exact name match (default false: case-insensitive substring, as Playwright getByRole). */
  exact?: boolean;
  /** 0-based index when several elements match. */
  nth?: number;
};

/**
 * A value a step types. Never a literal: always a placeholder resolved at replay time.
 *   {{profile.name}} {{profile:address}}  - profile.md fields
 *   {{vault:site/field}}                  - login vault (substituted only by the guard, on its own site)
 *   {{card:default/number}}               - wallet (only under an approved purchase)
 *   {{task.qty}} {{task:query}}           - task params
 *   {{inbox:code}} {{inbox.link}}         - values read from the site's inbox
 */
export type Placeholder = string;

export const PLACEHOLDER_RE = /^\{\{(profile|vault|card|task|inbox)[.:][^}]+\}\}$/;

/** True if `v` is exactly one placeholder (the only legal fill/select value in a flow). */
export function isPlaceholder(v: unknown): v is Placeholder {
  return typeof v === 'string' && PLACEHOLDER_RE.test(v);
}

/** What must hold after a step (checked by code, not the model). Role + name only; URLs without query strings. */
export type Postcondition = {
  /** Regex source matched against the top page URL (origin + path + hash, query stripped). */
  urlMatches?: string;
  visible?: { role: string; name: string };
  absent?: { role: string; name: string };
};

type StepBase = {
  /** Stable within a flow version, e.g. "s3" */
  id: string;
  /** Human label, e.g. "Click Add to cart" */
  label: string;
  post: Postcondition;
};

export type FlowStep =
  | (StepBase & { kind: 'goto'; url: string })
  /** finalPay: the final pay/place-order click. Replay stops before it unless request_purchase was approved. */
  | (StepBase & { kind: 'click'; target: Locator; finalPay?: boolean })
  | (StepBase & { kind: 'fill'; target: Locator; value: Placeholder })
  | (StepBase & { kind: 'select'; target: Locator; value: Placeholder })
  | (StepBase & { kind: 'press'; key: string; target?: Locator })
  /** A step the model does each time (judgement: pick the cheapest, read a code). `instruction` is what it is told. */
  | (StepBase & { kind: 'llm'; instruction: string });

export type FlowParam = { name: string; kind: 'string' | 'number' | 'boolean' | 'url'; required: boolean };

export type Flow = {
  /** e.g. "nordic-mugs.localhost/buy-mug" */
  id: string;
  /** Site the flow belongs to (no www.) */
  domain: string;
  /** Normalized intent, e.g. "buy" */
  intent: string;
  /** Increments on every repair; each version is its own record. */
  version: number;
  params: FlowParam[];
  steps: FlowStep[];
  /** 'payment': replay always stops before the final pay step unless a purchase is approved. */
  stopBefore?: 'payment';
  /** Free text for humans: what it does, known quirks. */
  note: string;
  status: 'candidate' | 'verified';
  provenance: { taskIds: string[]; parent?: { id: string; version: number } };
  /** P2 E3: set on a version made by a repair or a by-hand relearn of an existing flow: a reviewable change. */
  review?: FlowReview;
};

// ---------- P2 E3: heal-as-diff ----------
/**
 * locator_moved: the replaced steps kept kind, role, accessible name, value/key and postconditions; only the frame
 * chain, nth or exact changed (code-checked). Everything else is behaviour_changed and needs the user's approval.
 */
export type ReviewLabel = 'locator_moved' | 'behaviour_changed';
export type FlowReview = {
  /** pending: offered only when the approved version keeps failing, never in strict replay; superseded: a newer
   *  version of the same chain was approved. */
  state: 'pending' | 'approved' | 'rejected' | 'superseded';
  label: ReviewLabel;
  /** The version this one was repaired from. */
  from: number;
  /** Old and new steps of the change (labels redacted; they quote page text). */
  changes: { old?: FlowStep; new?: FlowStep }[];
  how: 'repair' | 'relearn';
  at: string;
  taskId?: string;
  by?: 'user' | 'eval';
  decidedAt?: string;
};
