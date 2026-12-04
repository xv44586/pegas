import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  envDir: '..',
  plugins: [react(), tailwindcss()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (/[/\\]node_modules[/\\](react|react-dom|scheduler)[/\\]/.test(id)) {
            return 'vendor-react';
          }
          if (
            /[/\\]node_modules[/\\](react-markdown|remark-gfm|remark-|rehype-|micromark|mdast|unist|hast|vfile|property-information|comma-separated-tokens|space-separated-tokens|html-url-attributes|devlop|decode-named-character-reference|character-entities|ccount|markdown-table|zwitch|bail|trough|is-plain-obj|longest-streak|trim-lines|estree-util|stringify-entities|unified)/.test(id)
          ) {
            return 'vendor-markdown';
          }
          if (/[/\\]node_modules[/\\]lucide-react[/\\]/.test(id)) {
            return 'vendor-icons';
          }
          if (/[/\\]node_modules[/\\]zod[/\\]/.test(id)) {
            return 'vendor-zod';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 4311,
    proxy: {
      '/v1': { target: 'http://127.0.0.1:4310', changeOrigin: true },
      '/healthz': { target: 'http://127.0.0.1:4310', changeOrigin: true },
    },
  },
});
