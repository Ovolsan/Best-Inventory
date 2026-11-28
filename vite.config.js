import { defineConfig } from 'vite';

// Tauri ожидает фиксированный порт в режиме разработки; на Android — адрес компьютера в сети.
const host = process.env.TAURI_DEV_HOST;
export default defineConfig({
  clearScreen: false,
  server: { port: 1430, strictPort: true, host: host || false, hmr: host ? { protocol: 'ws', host, port: 1431 } : undefined },
  build: { target: 'chrome110', outDir: 'dist' },
});
