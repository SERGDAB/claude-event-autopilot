import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { useCockpit } from '../cockpit';
import { PREFILL_EVENT, SUGGESTIONS, type PrefillDetail } from './chat/prefill';

type Attached = { key: string; name: string; path?: string; uploading: boolean; error?: string };
type Mode = 'chat' | 'scenario';

export default function Composer() {
  const { state, mode: srcMode, connected, send, api } = useCockpit();
  const [text, setText] = useState('');
  const [mode, setMode] = useState<Mode>('chat');
  const [dryRun, setDryRun] = useState(true);
  const [files, setFiles] = useState<Attached[]>([]);
  const [dragging, setDragging] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const busy = state.status !== 'idle';
  const uploading = files.some((f) => f.uploading);
  const canSend = text.trim().length > 0 && !uploading;
  const offline = srcMode === 'live' && !connected;

  // Other components (result cards, command palette) prefill the input.
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<PrefillDetail>).detail;
      if (!d || typeof d.text !== 'string') return;
      setText(d.text);
      if (d.mode) setMode(d.mode);
      requestAnimationFrame(() => {
        const ta = taRef.current;
        if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
      });
    };
    window.addEventListener(PREFILL_EVENT, on);
    return () => window.removeEventListener(PREFILL_EVENT, on);
  }, []);

  // Auto-grow textarea.
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 220)}px`;
  }, [text]);

  const addFiles = (list: FileList | File[]) => {
    for (const file of Array.from(list)) {
      const key = `${file.name}:${file.size}:${Date.now()}:${Math.random()}`;
      if (srcMode === 'replay') {
        setFiles((fs) => [...fs, { key, name: file.name, path: file.name, uploading: false }]);
        continue;
      }
      setFiles((fs) => [...fs, { key, name: file.name, uploading: true }]);
      const body = new FormData();
      body.append('file', file);
      api('/api/uploads', { method: 'POST', body })
        .then(async (r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const { path } = (await r.json()) as { path: string };
          setFiles((fs) => fs.map((f) => (f.key === key ? { ...f, path, uploading: false } : f)));
        })
        .catch((err: unknown) => {
          setFiles((fs) => fs.map((f) => (f.key === key ? { ...f, uploading: false, error: String(err instanceof Error ? err.message : err) } : f)));
        });
    }
  };

  const submit = () => {
    if (!canSend) return;
    const t = text.trim();
    if (mode === 'scenario') send({ t: 'scenario', text: t, dryRun });
    else {
      const paths = files.filter((f) => f.path).map((f) => f.path!);
      send({ t: 'send', text: t, files: paths.length ? paths : undefined });
    }
    setText('');
    setFiles([]);
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  };

  return (
    <div
      className="border-t border-zinc-800 bg-zinc-950 px-4 pb-4 pt-3"
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={onDrop}
    >
      <div className="mx-auto flex max-w-3xl flex-col gap-2">
        {offline && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-300">
            ⚠ Disconnected from the Autopilot server. Reconnecting…
          </div>
        )}

        {/* Suggestions */}
        <div className="flex gap-2 overflow-x-auto pb-0.5">
          {SUGGESTIONS.map((s) => (
            <button
              key={s.text} title={s.text}
              onClick={() => { setText(s.text); if (s.mode) setMode(s.mode); taRef.current?.focus(); }}
              className="shrink-0 rounded-full border border-zinc-800 bg-zinc-900 px-3 py-1 text-xs text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
            >
              {s.mode === 'scenario' && <span className="mr-1 text-amber-300">▶</span>}
              {s.label}
            </button>
          ))}
        </div>

        <div
          className={`rounded-xl border bg-zinc-900 transition-colors ${
            dragging ? 'border-sky-500 bg-sky-500/5' : mode === 'scenario' ? 'border-amber-500/40' : 'border-zinc-800 focus-within:border-zinc-600'
          }`}
        >
          {/* Attached files */}
          <AnimatePresence initial={false}>
            {files.length > 0 && (
              <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }}
                className="flex flex-wrap gap-1.5 px-3 pt-2.5">
                {files.map((f) => (
                  <span key={f.key}
                    className={`flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs ${
                      f.error ? 'border-red-500/50 text-red-300' : 'border-zinc-700 bg-zinc-800 text-zinc-300'
                    }`}>
                    {f.uploading ? <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-zinc-500 border-t-transparent" /> : '📎'}
                    <span className="max-w-[12rem] truncate">{f.name}</span>
                    {f.error && <span title={f.error}>· failed</span>}
                    <button aria-label={`Remove ${f.name}`} className="text-zinc-500 hover:text-zinc-200"
                      onClick={() => setFiles((fs) => fs.filter((x) => x.key !== f.key))}>✕</button>
                  </span>
                ))}
              </motion.div>
            )}
          </AnimatePresence>

          {dragging && <div className="px-3 pt-2 text-xs text-sky-300">Drop files to attach</div>}

          <textarea
            ref={taRef} value={text} rows={1}
            onChange={(e) => setText(e.target.value)} onKeyDown={onKey}
            placeholder={mode === 'scenario' ? 'Describe a scenario to test, step by step…' : 'Ask Autopilot to do something on the web…'}
            className="block max-h-[220px] w-full resize-none bg-transparent px-3 py-2.5 text-[15px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
          />

          <div className="flex items-center gap-2 px-2 pb-2">
            <button
              title="Attach files" aria-label="Attach files" onClick={() => fileRef.current?.click()}
              disabled={mode === 'scenario'}
              className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-30 disabled:hover:bg-transparent"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
              </svg>
            </button>
            <input ref={fileRef} type="file" multiple hidden
              onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ''; }} />

            {/* Mode switch */}
            <div className="flex rounded-lg border border-zinc-800 bg-zinc-950 p-0.5 text-xs">
              {(['chat', 'scenario'] as const).map((m) => (
                <button key={m} onClick={() => setMode(m)}
                  className={`rounded-md px-2.5 py-1 ${mode === m ? (m === 'scenario' ? 'bg-amber-500/20 text-amber-200' : 'bg-zinc-700 text-white') : 'text-zinc-400 hover:text-zinc-200'}`}>
                  {m === 'chat' ? 'Chat' : 'Scenario test'}
                </button>
              ))}
            </div>

            {mode === 'scenario' && (
              <label className="flex cursor-pointer select-none items-center gap-1.5 text-xs text-zinc-300" title="Dry-run stops one click before paying">
                <button
                  role="switch" aria-checked={dryRun} onClick={() => setDryRun((d) => !d)}
                  className={`relative h-4 w-7 rounded-full transition-colors ${dryRun ? 'bg-emerald-500' : 'bg-zinc-700'}`}
                >
                  <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white transition-all ${dryRun ? 'left-3.5' : 'left-0.5'}`} />
                </button>
                <span>
                  Dry-run {dryRun ? <b className="text-emerald-300">ON</b> : <b className="text-red-300">OFF</b>}
                  <span className="text-zinc-500"> · {dryRun ? 'stops before paying' : 'may pay (approval required)'}</span>
                </span>
              </label>
            )}

            <div className="ml-auto flex items-center gap-2">
              {busy && (
                <button onClick={() => send({ t: 'stop' })}
                  className="flex items-center gap-1.5 rounded-lg bg-zinc-100 px-3 py-1.5 text-sm font-medium text-zinc-900 hover:bg-white">
                  <span className="inline-block h-2.5 w-2.5 rounded-sm bg-zinc-900" /> Stop
                </button>
              )}
              {(!busy || text.trim()) && (
                <button onClick={submit} disabled={!canSend}
                  className={`rounded-lg px-3 py-1.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-40 ${
                    mode === 'scenario' ? 'bg-amber-400 text-zinc-950 hover:bg-amber-300' : 'bg-zinc-100 text-zinc-900 hover:bg-white'
                  }`}>
                  {mode === 'scenario' ? 'Run test' : 'Send'}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
