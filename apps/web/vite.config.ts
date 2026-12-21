import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// 100% static: no server code, no proxy. Live checks call public RPCs / Horizon (CORS *) from the browser.
export default defineConfig({
  plugins: [react()],
  build: { target: 'es2022', sourcemap: false, chunkSizeWarningLimit: 2500 },
  define: { 'process.env.NODE_DEBUG': 'undefined' },
});
