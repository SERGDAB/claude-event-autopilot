// C3: suite routes (behind the bearer check; registered from server/plugins.ts).
//   GET  /api/suites          the cockpit's "Site suites" panel
//   POST /api/suites/answer   the unattended runner's answer to ONE named question: an ask gets text, an approval can
//                             only be denied. Keyed by question id, so an answer can never land on a different pending
//                             request (POST /api/tasks/:id/answer resolves whichever request of the task is first).
import { z } from 'zod';
import { getRuntime, registerRoutes } from '../runtime.js';
import { suiteStatus } from './status.js';

const AnswerBody = z.object({ taskId: z.string().min(1).max(64), questionId: z.string().min(1).max(64), text: z.string().max(2000) });

registerRoutes((app) => {
  app.get('/api/suites', (_req, res) => {
    try { res.json({ suites: suiteStatus() }); } catch (e) { res.status(500).json({ error: (e as Error).message }); }
  });
  app.post('/api/suites/answer', (req, res) => {
    const b = AnswerBody.safeParse(req.body ?? {});
    if (!b.success) { res.status(400).json({ error: 'invalid body' }); return; }
    const tm = getRuntime()?.tm;
    if (!tm) { res.status(503).json({ error: 'not ready' }); return; }
    const q = tm.view(b.data.taskId)?.question;
    if (!q || q.id !== b.data.questionId) { res.status(409).json({ ok: false, error: 'that question is no longer pending' }); return; }
    if (q.kind === 'setup') { res.status(409).json({ ok: false, error: 'setup is cockpit-only' }); return; }
    const ok = q.kind === 'approval' ? tm.resolveApproval(q.id, 'denied') : tm.resolveAsk(q.id, b.data.text);
    res.json({ ok, ...(q.kind === 'approval' ? { decision: 'denied' } : {}) });
  });
});

export {};
