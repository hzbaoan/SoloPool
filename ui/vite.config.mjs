import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: { alias: { '@solo-pool/shared': fileURLToPath(new URL('../packages/shared/src/index.ts', import.meta.url)) } },
  build: { outDir: 'dist/solo-pool', emptyOutDir: true, target: 'es2023', sourcemap: false, reportCompressedSize: true },
  server: { host: '127.0.0.1', proxy: { '/api': 'http://127.0.0.1:3334' } },
});
