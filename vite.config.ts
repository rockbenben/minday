import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  root: resolve(import.meta.dirname, 'src/client'),
  publicDir: 'public',
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: 3001,
    proxy: {
      '/api/': 'http://127.0.0.1:3000',
    },
  },
  build: {
    outDir: resolve(import.meta.dirname, 'dist/client'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('@ant-design') || id.includes('/antd/') || id.includes('\\antd\\') || id.includes('rc-')) {
            return 'v-antd';
          }
          return undefined;
        },
      },
    },
  },
});
