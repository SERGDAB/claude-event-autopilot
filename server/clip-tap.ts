// P2 F1: read-only frame tap for `autopilot clip`. GET /api/clip/frames streams the browser's screencast `frame`
// events (the same ones the cockpit's live view gets) as server-sent events: {ts, jpegBase64}. Nothing else, no write
// channel. Behind the daemon's bearer check (routes mount after it) and only on a daemon started with
// AUTOPILOT_CLIP_TAP=1, which `autopilot clip` sets for its own throwaway daemon. Frames held back by the card /
// payment gate (B3) never reach the bus, so they never reach the clip either.
import { getRuntime, registerRoutes } from './runtime.js';

registerRoutes((app) => {
  if (process.env.AUTOPILOT_CLIP_TAP !== '1') return;
  app.get('/api/clip/frames', (req, res) => {
    const rt = getRuntime();
    if (!rt) { res.status(503).json({ error: 'not ready' }); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(': frames\n\n');
    const off = rt.bus.subscribe((e) => {
      if (e.t !== 'frame' || res.writableNeedDrain) return; // a slow reader drops frames instead of piling them up
      res.write(`data: ${JSON.stringify({ ts: e.ts, jpegBase64: e.jpegBase64 })}\n\n`);
    });
    req.on('close', () => { off(); });
  });
});
