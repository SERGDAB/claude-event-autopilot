#!/usr/bin/env bash
# Stage backup: replay the newest golden recording (or the fixture) in the cockpit, no backend needed.
set -euo pipefail
cd "$(dirname "$0")/.."
HOME_DIR="${AUTOPILOT_HOME:-$HOME/.autopilot}"
[ -d web/dist ] || (cd web && npm install && npm run build)
latest=$(ls -t "$HOME_DIR"/runs/golden/*.jsonl workspace/runs/golden/*.jsonl 2>/dev/null | head -1 || true)
if [ -n "$latest" ]; then cp "$latest" web/dist/golden.jsonl; file=golden.jsonl; else file=demo.jsonl; fi
echo "Replaying $file (speed 1x; add &speed=2 or 4 in the URL)"
(sleep 2; open "http://localhost:4173/?replay=/$file") &
cd web && npx vite preview --port 4173 --strictPort
