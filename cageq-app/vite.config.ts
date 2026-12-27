import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react()],
  // The render workers (timeScopeWorker.ts) are ES modules: they import the WebAssembly module and
  // share code with the page, which the default classic-script bundle can't split.
  worker: { format: "es" as const },
  // The page loads from disk, so one file of about 700 kB is fine (the default limit is 500, for the
  // web). Still limited, to notice if a large package slips in.
  build: { chunkSizeWarningLimit: 1000 },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
