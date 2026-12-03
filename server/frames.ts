// Live View frames: browser screenshots from tool_result image blocks -> `frame` events, at most 2 per second.
// No native image libs: the base64 is passed through as-is. Claude in Chrome sends image/jpeg; Playwright sends
// image/png, which is also passed through under the `jpegBase64` field name — browsers sniff the real format from
// the bytes, so a `data:image/jpeg;base64,...` URL still renders a PNG.
import type { Bus } from './types.js';

const MIN_INTERVAL_MS = 500; // 2 frames per second

export interface FrameStream {
  /** Offer a screenshot. Emitted now, or kept as the pending frame and flushed when the window ends. */
  push(base64: string, mediaType?: string, domain?: string): void;
  /** The most recent screenshot seen (emitted or not), for approval cards and report steps. */
  latest(): string | undefined;
  /** Drop the pending frame and the latest one (e.g. between tasks). */
  clear(): void;
}

let lastCreated: FrameStream | null = null;

// P2 B3: one gate for every frame (screencast or screenshot): true = withhold (card context, payment hand-off). Checked
// when a frame is offered AND when a pending frame is flushed, so a frame held back by the rate limit cannot slip out
// after hidden mode turned on.
let gate: (() => boolean) | null = null;
export function setFrameGate(fn: (() => boolean) | null) { gate = fn; }
const gated = () => { try { return !!gate?.(); } catch { return true; } };

/** Latest frame of the most recently created stream (convenience getter for other modules). */
export function getLatestFrame(): string | undefined {
  return lastCreated?.latest();
}

export function createFrameStream(bus: Bus): FrameStream {
  let latest: string | undefined;
  let lastEmit = 0;
  let pending: { data: string; domain?: string } | null = null;
  let timer: NodeJS.Timeout | null = null;

  const emit = (data: string, domain?: string) => {
    lastEmit = Date.now();
    bus.emit(domain ? { t: 'frame', jpegBase64: data, domain } : { t: 'frame', jpegBase64: data });
  };

  const flush = () => {
    timer = null;
    if (!pending) return;
    const p = pending;
    pending = null;
    if (gated()) return; // P2 B3
    emit(p.data, p.domain);
  };

  const stream: FrameStream = {
    push(base64, mediaType, domain) {
      if (!base64) return;
      if (mediaType && !/^image\//.test(mediaType)) return;
      if (gated()) { pending = null; return; } // P2 B3
      latest = base64;
      const wait = lastEmit + MIN_INTERVAL_MS - Date.now();
      if (wait <= 0 && !timer) {
        emit(base64, domain);
        return;
      }
      // Inside the window: keep only the newest frame and flush it when the window ends.
      pending = { data: base64, domain };
      if (!timer) timer = setTimeout(flush, Math.max(0, wait));
    },
    latest: () => latest,
    clear() {
      if (timer) clearTimeout(timer);
      timer = null;
      pending = null;
      latest = undefined;
    },
  };
  lastCreated = stream;
  return stream;
}
