import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

// NOTE: Secrets (GEMINI_API_KEY, API_TOKEN) are read by the Node server only and
// are never injected into the browser bundle.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
    },
  },
  server: {
    // HMR is disabled in AI Studio via DISABLE_HMR env var.
    hmr: process.env.DISABLE_HMR !== 'true',
    // When running the UI alone (`npm run dev:ui`), forward API calls to the server.
    proxy: {
      '/api': 'http://localhost:3001',
      '/mcp': 'http://localhost:3001',
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
  },
} as Parameters<typeof defineConfig>[0]);
