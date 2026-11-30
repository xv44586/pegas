import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  envDir: '..',
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: 4311,
    proxy: {
      '/v1': { target: 'http://127.0.0.1:4310', changeOrigin: true },
      '/healthz': { target: 'http://127.0.0.1:4310', changeOrigin: true },
    },
  },
});
