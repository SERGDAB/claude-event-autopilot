// Event source + context. Replay: ?replay=<file>.jsonl (served from web/public or any URL).
// Live (default): WebSocket /ws?token=<token from ?token=>. Components use useCockpit().
import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import { activeTaskIds, focusView, initialState, reduce, type ClientMsg, type Stamped, type State } from './state';

type Action = { type: 'event'; e: Stamped } | { type: 'reset' };
const root = (s: State, a: Action): State => (a.type === 'reset' ? initialState : reduce(s, a.e));

export type ReplayControls = {
  file: string; speed: 1 | 2 | 4; setSpeed: (s: 1 | 2 | 4) => void;
  playing: boolean; toggle: () => void; restart: () => void; progress: number; // 0..1
  events: Stamped[]; pos: number;
  /** Jump to just after event n (0 = start). Rebuilds state from the recording. */
  seek: (n: number) => void;
  /** Interactive replay: playback is holding at an approval / hand-off until you answer it. */
  waiting: boolean;
};

export type Cockpit = {
  /** P2 F2: the focused task's view (focusView); `all` is every task's state. */
  state: State;
  all: State;
  /** P2 F2: the task on screen (undefined: the newest active task). */
  focus?: string;
  setFocus: (id: string | undefined) => void;
  mode: 'replay' | 'live';
  connected: boolean;
  send: (m: ClientMsg) => void;
  /** Authenticated fetch to the server API (live mode). */
  api: (path: string, init?: RequestInit) => Promise<Response>;
  replay?: ReplayControls;
  careful: boolean; setCareful: (on: boolean) => void;
  bigFont: boolean; setBigFont: (on: boolean) => void;
};

const Ctx = createContext<Cockpit | null>(null);
export const useCockpit = () => {
  const c = useContext(Ctx);
  if (!c) throw new Error('useCockpit outside <CockpitProvider>');
  return c;
};

const params = new URLSearchParams(location.search);
const TOKEN = params.get('token') ?? '';
const REPLAY = params.get('replay');
const MAX_GAP_MS = 3000; // compress long idle gaps in recordings (keeps the demo readable, not sluggish)
// Interactive replay (default): playback holds at each approval / hand-off until you answer it. ?auto=1 plays straight through.
const INTERACTIVE = params.get('auto') !== '1';

/** In interactive replay, is the next recorded event a resolution the user has not given yet? */
function holdFor(e: Stamped | undefined, s: State): 'wait' | 'skip' | null {
  if (!INTERACTIVE || !e) return null;
  if (e.t === 'approval_resolved') return s.approvals.find((a) => a.id === e.id)?.decision ? 'skip' : 'wait';
  if (e.t === 'ask_resolved') return s.asks.find((a) => a.id === e.id)?.resolved ? 'skip' : 'wait';
  return null;
}

export function CockpitProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(root, initialState);
  const [connected, setConnected] = useState(false);
  const [careful, setCarefulState] = useState(true);
  const [bigFont, setBigFont] = useState(false);
  const [focus, setFocus] = useState<string | undefined>(undefined); // P2 F2
  const ws = useRef<WebSocket | null>(null);
  const nowRef = useRef(0);
  nowRef.current = state.now;
  const localSeq = useRef(0);

  // ----- replay -----
  const [events, setEvents] = useState<Stamped[]>([]);
  const [speed, setSpeed] = useState<1 | 2 | 4>((Number(params.get('speed')) as 1 | 2 | 4) || 1);
  // Replay starts paused behind the title card unless ?intro=0.
  const [playing, setPlaying] = useState(params.get('intro') === '0');
  const [pos, setPos] = useState(0);
  const posRef = useRef(0);

  useEffect(() => {
    if (!REPLAY) return;
    fetch(REPLAY).then((r) => r.text()).then((txt) => {
      const evs = txt.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as Stamped);
      evs.forEach((e, i) => { if (typeof e.ts !== 'number') e.ts = (evs[i - 1]?.ts ?? 0) + 300; });
      setEvents(evs);
      setConnected(true);
    }).catch(() => dispatch({ type: 'event', e: { t: 'toast', level: 'error', text: `Could not load ${REPLAY}`, ts: Date.now() } }));
  }, []);

  const hold = REPLAY ? holdFor(events[pos], state) : null;

  useEffect(() => {
    if (!REPLAY || !playing || pos >= events.length || hold === 'wait') return;
    const e = events[pos];
    const prev = events[pos - 1];
    // The user already answered live: drop the recorded answer after a short beat.
    const gap = hold === 'skip' ? 350 / speed : prev ? Math.min(Math.max(e.ts - prev.ts, 0), MAX_GAP_MS) / speed : 0;
    const id = setTimeout(() => {
      if (hold !== 'skip') dispatch({ type: 'event', e });
      posRef.current = pos + 1; setPos(pos + 1);
    }, gap);
    return () => clearTimeout(id);
  }, [events, pos, playing, speed, hold]);

  const seek = useCallback((n: number) => {
    const to = Math.max(0, Math.min(events.length, Math.round(n)));
    dispatch({ type: 'reset' });
    for (let i = 0; i < to; i++) dispatch({ type: 'event', e: events[i] });
    posRef.current = to; setPos(to);
  }, [events]);

  const restart = useCallback(() => { dispatch({ type: 'reset' }); posRef.current = 0; setPos(0); setPlaying(true); }, []);

  // ----- live -----
  useEffect(() => {
    if (REPLAY) return;
    let stopped = false;
    let retry = 500;
    let timer: ReturnType<typeof setTimeout>;
    const open = () => {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const sock = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(TOKEN)}`);
      ws.current = sock;
      sock.onopen = () => {
        retry = 500; setConnected(true); dispatch({ type: 'reset' }); // server replays current task on connect
        // P2: the server remembers Strict/careful mode across restarts; show its value, not a local default.
        fetch('/api/settings', { headers: { Authorization: `Bearer ${TOKEN}` } })
          .then((r) => (r.ok ? r.json() : null)).then((j) => { if (j && typeof j.careful === 'boolean') setCarefulState(j.careful); })
          .catch(() => {});
      };
      sock.onmessage = (m) => {
        try {
          const e = JSON.parse(m.data) as Stamped;
          if (typeof e.ts !== 'number') e.ts = Date.now();
          dispatch({ type: 'event', e });
        } catch { /* ignore malformed */ }
      };
      sock.onclose = () => {
        setConnected(false);
        if (!stopped) timer = setTimeout(open, (retry = Math.min(retry * 2, 8000)));
      };
    };
    open();
    return () => { stopped = true; clearTimeout(timer); ws.current?.close(); };
  }, []);

  // ----- outgoing -----
  const focusRef = useRef<string | undefined>(undefined);
  // only a task that still runs or waits (an ended one would make the server fall back anyway)
  focusRef.current = [focus, state.currentTaskId].find((id) => !!id && activeTaskIds(state).includes(id));
  const send = useCallback((m0: ClientMsg) => {
    // P2 F2: chat and stop go to the task on screen (the server routes by taskId; an ended task gets a new task)
    let m = m0;
    if ((m.t === 'send' || m.t === 'stop') && !m.taskId && focusRef.current) m = { ...m, taskId: focusRef.current };
    if (!REPLAY) { ws.current?.readyState === WebSocket.OPEN && ws.current.send(JSON.stringify(m)); return; }
    // Replay: echo locally so buttons visibly work on stage. Stamp on the recorded clock, not wall time,
    // so durations ("Agent time", toast windows) don't jump by however long ago the recording was made.
    const ts = nowRef.current + 1;
    const echo = (e: Stamped) => dispatch({ type: 'event', e });
    if (m.t === 'approve') echo({ t: 'approval_resolved', id: m.id, decision: m.decision, ts });
    else if (m.t === 'answer') echo({ t: 'ask_resolved', id: m.id, ts });
    else if (m.t === 'send' || m.t === 'scenario') echo({ t: 'user_msg', msgId: `local:${++localSeq.current}`, text: m.text, files: m.t === 'send' ? m.files : undefined, ts });
    else if (m.t === 'stop') echo({ t: 'toast', level: 'info', text: 'Stop sent (replay)', ts });
  }, []);

  const api = useCallback((path: string, init: RequestInit = {}) =>
    fetch(path, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${TOKEN}` } }), []);

  const setCareful = useCallback((on: boolean) => { setCarefulState(on); send({ t: 'careful', on }); }, [send]);

  useEffect(() => { document.documentElement.classList.toggle('big-font', bigFont); }, [bigFont]);

  const view = useMemo(() => focusView(state, focus), [state, focus]); // P2 F2
  // P2 F2: a focused task that ended stays on screen until the user picks another; with one active task, follow it
  useEffect(() => { if (focus && !state.tasks[focus]) setFocus(undefined); }, [focus, state.tasks]);
  const value = useMemo<Cockpit>(() => ({
    state: view, all: state, focus, setFocus,
    mode: REPLAY ? 'replay' : 'live', connected, send, api, careful, setCareful, bigFont, setBigFont,
    replay: REPLAY ? {
      file: REPLAY, speed, setSpeed, playing, toggle: () => setPlaying((p) => !p), restart,
      progress: events.length ? pos / events.length : 0,
      events, pos, seek, waiting: hold === 'wait',
    } : undefined,
  }), [view, state, focus, connected, send, api, careful, setCareful, bigFont, speed, playing, restart, events, pos, seek, hold]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Current time on the event clock: recorded time in replay, wall time live. Re-renders every second. */
export function useNow(): number {
  const { state, mode } = useCockpit();
  useTick(1000);
  return mode === 'replay' ? state.now : Date.now();
}

/** Re-render every `ms` so timers and "stale" badges tick. */
export function useTick(ms = 1000) {
  const [, set] = useState(0);
  useEffect(() => { const id = setInterval(() => set((n) => n + 1), ms); return () => clearInterval(id); }, [ms]);
}
