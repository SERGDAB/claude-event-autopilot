import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Dev: Vite on :5173 proxies /api and /ws to the Autopilot server (P1), default port 7777.
const target = process.env.AUTOPILOT_URL ?? 'http://127.0.0.1:7777';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // Inline (empty) PostCSS config so Vite never picks up a postcss.config.js from a parent folder.
  css: { postcss: {} },
  server: {
    port: 5173,
    fs: { allow: ['..'] },
    proxy: {
      '/api': target,
      '/ws': { target, ws: true },
    },
  },
});
