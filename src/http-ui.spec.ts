import { FastifyAdapter } from '@nestjs/platform-fastify';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gzipSync, gunzipSync } from 'node:zlib';
import { registerDashboard } from './http-ui';

describe('integrated dashboard', () => {
  const root = mkdtempSync(join(tmpdir(), 'solo-pool-ui-'));
  const server = new FastifyAdapter().getInstance();

  beforeAll(async () => {
    writeFileSync(join(root, 'index.html'), '<html>solo dashboard</html>');
    writeFileSync(join(root, 'main.0123456789abcdef.js'), 'window.solo = true;');
    writeFileSync(join(root, 'main.0123456789abcdef.js.br'), brotliCompressSync('window.solo = true;'));
    writeFileSync(join(root, 'main.0123456789abcdef.js.gz'), gzipSync('window.solo = true;'));
    server.get('/api/info', async () => ({ solo: true }));
    await registerDashboard(server, root);
    await server.ready();
  });

  afterAll(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('serves the index and deep links', async () => {
    for (const url of ['/', '/app/bc1qexample', '/app/bc1qexample/worker/1', '/app/bc1qexample/worker/1/extra']) {
      const response = await server.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('solo dashboard');
      expect(response.headers['cache-control']).toBe('no-cache');
    }
  });

  it('keeps API misses and missing assets as 404', async () => {
    for (const url of ['/api/missing', '/api', '/missing.js', '/settings', '/.env', '/%2e%2e/package.json']) {
      const response = await server.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain('solo dashboard');
    }
    expect((await server.inject({ method: 'GET', url: '/api/info' })).json()).toEqual({ solo: true });
  });

  it('caches only content-addressed bundles permanently', async () => {
    const response = await server.inject({ method: 'GET', url: '/main.0123456789abcdef.js' });
    expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });

  it('negotiates precompressed bundles without runtime compression', async () => {
    for (const [encoding, decompress] of [['br', brotliDecompressSync], ['gzip', gunzipSync]] as const) {
      const response = await server.inject({ method: 'GET', url: '/main.0123456789abcdef.js',
        headers: { 'accept-encoding': encoding } });
      expect(response.headers['content-encoding']).toBe(encoding);
      expect(response.headers.vary).toBe('Accept-Encoding');
      expect(decompress(response.rawPayload).toString()).toBe('window.solo = true;');
      expect(response.headers['cache-control']).toContain('immutable');
    }
    const identity = await server.inject({ method: 'GET', url: '/main.0123456789abcdef.js',
      headers: { 'accept-encoding': 'br;q=0, gzip;q=0' } });
    expect(identity.headers['content-encoding']).toBeUndefined();
    expect(identity.headers.vary).toBe('Accept-Encoding');
  });
});
