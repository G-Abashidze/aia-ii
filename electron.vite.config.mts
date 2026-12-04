import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';

const alias = { '@shared': resolve(import.meta.dirname, 'src/shared') };

// Every dependency is bundled into the output (externalizeDeps: false), so the
// packaged app ships no node_modules. Only `electron` and Node built-ins stay external.
export default defineConfig({
  main: {
    resolve: { alias },
    build: {
      externalizeDeps: false,
    },
  },
  preload: {
    resolve: { alias },
    build: {
      // A sandboxed preload must be one self-contained CommonJS file.
      externalizeDeps: false,
    },
  },
  renderer: {
    resolve: { alias },
    plugins: [react()],
  },
});
