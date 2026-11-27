import { FastifyAdapter } from '@nestjs/platform-fastify';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import fs = require('node:fs');
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { registerP2pManagement } from './http-p2p-management';
import { registerDashboard } from './http-ui';

const UUID = 'efad6b41-fdb6-488f-9f3f-a96f111f9342';
const UUID_X = '{0xefad6b41,0xfdb6,0x488f,{0x9f,0x3f,0xa9,0x6f,0x11,0x1f,0x93,0x42}}';

function backend() {
  return {
    getPeers: jest.fn().mockResolvedValue([{ peer: 'node.example:8333', isManaged: true }]),
    getAutoStatus: jest.fn().mockResolvedValue({ available: true }),
    updateAutoSettings: jest.fn().mockImplementation(async value => ({ settings: value })),
    clearBlacklist: jest.fn().mockResolvedValue({ blacklistedPeers: 0 }),
    addPeer: jest.fn().mockResolvedValue(undefined),
    removePeer: jest.fn().mockResolvedValue(true),
    importPeers: jest.fn().mockResolvedValue(undefined),
    exportManagedPeers: jest.fn().mockResolvedValue(['node.example:8333']),
    probePeer: jest.fn().mockResolvedValue(12.5),
  };
}

describe('P2P peer management HTTP', () => {
  const server = new FastifyAdapter({ routerOptions: { caseSensitive: false } }).getInstance();
  const peers = backend();
  const root = mkdtempSync(join(tmpdir(), 'solo-p2p-ui-'));
  let cookie: string;
  let csrfToken: string;

  beforeAll(async () => {
    writeFileSync(join(root, 'index.html'), '<html>pool dashboard</html>');
    writeFileSync(join(root, 'main.0123456789abcdef.js'), 'window.pool = true;');
    registerP2pManagement(server, peers, { get: key => key === 'p2p_fast_peer_uuid' ? UUID : undefined } as any);
    await registerDashboard(server, root);
    await server.ready();
    const response = await server.inject(`/${UUID}`);
    cookie = String(response.headers['set-cookie']).split(';')[0];
    const page = await server.inject({ url: '/p2p-fast-peers', headers: { cookie } });
    csrfToken = page.body.match(/name="p2p-csrf-token" content="([0-9a-f]{64})"/)[1];
  });

  afterAll(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('exchanges the UUID for a private HttpOnly session and redirects away from the credential', async () => {
    const response = await server.inject({ url: `/${UUID.toUpperCase()}`, headers: { 'x-forwarded-proto': 'https' } });
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe('/p2p-fast-peers');
    expect(response.headers['set-cookie']).toContain('HttpOnly; SameSite=Strict; Secure');
    expect(response.headers['set-cookie']).toContain('Max-Age=43200');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.body).not.toContain(UUID);
    expect((await server.inject('/00000000-0000-0000-0000-000000000000')).statusCode).toBe(404);
  });

  it.each([UUID.replace(/-/g, ''), `{${UUID}}`, `(${UUID})`, UUID_X])
  ('accepts UUID entry representations: %s', async entry => {
    const response = await server.inject(`/${encodeURIComponent(entry)}`);
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe('/p2p-fast-peers');
    expect(response.headers['set-cookie']).toContain(cookie);
  });

  it('requires the session for the page and every API route', async () => {
    expect((await server.inject('/p2p-fast-peers')).statusCode).toBe(404);
    for (const [method, url] of [
      ['GET', '/api/p2p-fast/peers'], ['GET', '/api/p2p-fast/auto'],
      ['PUT', '/api/p2p-fast/auto'], ['DELETE', '/api/p2p-fast/auto/blacklist'],
      ['POST', '/api/p2p-fast/peers'], ['DELETE', '/api/p2p-fast/peers?peer=a:8333'],
      ['POST', '/api/p2p-fast/peers/import'], ['GET', '/api/p2p-fast/peers/export'],
      ['POST', '/api/p2p-fast/peers/probe?peer=a:8333'],
    ] as const) {
      const response = await server.inject({ method, url });
      expect(response.statusCode).toBe(401);
      expect(response.body).toBe('');
      expect(response.headers['cache-control']).toBe('no-store');
    }
    expect((await server.inject({ url: '/api/p2p-fast/peers', headers: { cookie: 'p2p_fast_admin=bad' } })).statusCode).toBe(401);
    expect((await server.inject({ url: '/api/p2p-fast/peers', headers: { cookie: `${cookie}; ${cookie}` } })).statusCode).toBe(401);
  });

  it('matches management paths without regard to casing, like ASP.NET', async () => {
    expect((await server.inject({ url: '/API/P2P-FAST/PEERS', headers: { cookie } })).statusCode).toBe(200);
    expect((await server.inject({ url: '/P2P-FAST-PEERS', headers: { cookie } })).statusCode).toBe(200);
  });

  it('serves the complete management UI and retains normal dashboard assets', async () => {
    const response = await server.inject({ url: '/p2p-fast-peers', headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('P2P Fast Peers - Solo Pool');
    expect(response.body).toContain('fixed-inactive');
    expect(response.body).toContain(`name="p2p-csrf-token" content="${csrfToken}"`);
    expect(response.body).not.toContain('__P2P_FAST_CSRF_TOKEN__');
    expect(response.body).not.toContain(cookie.split('=')[1]);
    expect(response.headers['x-frame-options']).toBe('DENY');
    expect((await server.inject('/index.html')).body).toContain('pool dashboard');
    expect((await server.inject('/main.0123456789abcdef.js')).body).toContain('window.pool');
    expect((await server.inject('/app/bc1qexample')).statusCode).toBe(200);
  });

  it('rejects cross-origin mutations with an otherwise valid session', async () => {
    for (const headers of [
      { origin: 'https://untrusted.example' },
      { origin: 'null' },
      { origin: 'http://192.168.1.5:3334', host: 'solo-pool:3334' },
      { origin: 'http://192.168.1.5:3334', host: 'solo-pool:3334', 'x-p2p-csrf-token': '0'.repeat(64) },
      { origin: 'http://192.168.1.5:3334', host: 'solo-pool:3334', 'x-forwarded-host': '192.168.1.5:3334' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'cross-site', 'x-p2p-csrf-token': csrfToken },
    ]) {
      const response = await server.inject({ method: 'POST', url: '/api/p2p-fast/peers',
        headers: { cookie, ...headers }, payload: { peer: 'other.example:8333' } });
      expect(response.statusCode).toBe(403);
    }
    expect(peers.addPeer).not.toHaveBeenCalled();
  });

  it.each([
    { origin: 'http://192.168.1.5:3334', host: '192.168.1.5:3334' },
    { origin: 'http://192.168.1.5:4334', host: 'solo-pool:3334' },
    { origin: 'https://umbrel.example', host: 'solo-pool:3334' },
    { origin: 'null', host: '192.168.1.5:3334' },
  ])('accepts page-authenticated settings behind LAN/proxy headers: %p', async headers => {
    const settings = { enabled: true, targetPeers: 12, inactiveHours: 6, enableIpv6: false, fixedInactiveHours: 24 };
    const response = await server.inject({ method: 'PUT', url: '/api/p2p-fast/auto',
      headers: { cookie, ...headers, 'x-p2p-csrf-token': csrfToken }, payload: settings });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ settings });
    expect(peers.updateAutoSettings).toHaveBeenCalledWith(settings, expect.any(AbortSignal));
  });

  it('still requires a valid session when a request supplies the page token', async () => {
    const response = await server.inject({ method: 'POST', url: '/api/p2p-fast/peers',
      headers: { 'x-p2p-csrf-token': csrfToken }, payload: { peer: 'other.example:8333' } });
    expect(response.statusCode).toBe(401);
  });

  it('handles add, remove, probe, import and export with the source API contract', async () => {
    const add = await server.inject({ method: 'POST', url: '/api/p2p-fast/peers', headers: { cookie }, payload: { peer: 'node.example:8333' } });
    expect(add.statusCode).toBe(200);
    expect(peers.addPeer).toHaveBeenCalledWith('node.example:8333', expect.any(AbortSignal));
    expect(add.json()).toEqual(await peers.getPeers());
    const probe = await server.inject({ method: 'POST', url: '/api/p2p-fast/peers/probe?peer=node.example%3A8333', headers: { cookie } });
    expect(probe.json()).toEqual({ peer: 'node.example:8333', tcp_ping_ms: 12.5 });
    expect(peers.probePeer).toHaveBeenCalledWith('node.example:8333', expect.any(AbortSignal));
    const imported = await server.inject({ method: 'POST', url: '/api/p2p-fast/peers/import', headers: { cookie }, payload: ['node.example:8333'] });
    expect(imported.statusCode).toBe(200);
    expect(peers.importPeers).toHaveBeenCalledWith(['node.example:8333'], expect.any(AbortSignal));
    const exported = await server.inject({ url: '/api/p2p-fast/peers/export', headers: { cookie } });
    expect(exported.json()).toEqual(['node.example:8333']);
    expect(exported.headers['content-disposition']).toContain('p2p-fast-peers.json');
    expect(exported.headers['cache-control']).toBe('no-store');
    expect((await server.inject({ method: 'DELETE', url: '/api/p2p-fast/peers?peer=node.example:8333', headers: { cookie } })).statusCode).toBe(200);
    peers.removePeer.mockResolvedValueOnce(false);
    expect((await server.inject({ method: 'DELETE', url: '/api/p2p-fast/peers?peer=missing:8333', headers: { cookie } })).statusCode).toBe(404);
  });

  it('validates JSON input and maps endpoint conflicts and probe failures', async () => {
    for (const payload of [null, [], { peer: 123 }, { peer: '' }]) {
      expect((await server.inject({ method: 'POST', url: '/api/p2p-fast/peers', headers: { cookie }, payload })).statusCode).toBe(400);
    }
    expect((await server.inject({ method: 'POST', url: '/api/p2p-fast/peers/import', headers: { cookie }, payload: ['a:8333', 1] })).statusCode).toBe(400);
    peers.addPeer.mockRejectedValueOnce(new Error('Peer is already configured'));
    expect((await server.inject({ method: 'POST', url: '/api/p2p-fast/peers', headers: { cookie }, payload: { peer: 'node.example:8333' } })).statusCode).toBe(409);
    peers.probePeer.mockRejectedValueOnce(new Error('TCP connect timed out'));
    expect((await server.inject({ method: 'POST', url: '/api/p2p-fast/peers/probe?peer=node.example:8333', headers: { cookie } })).statusCode).toBe(502);
  });

  it('applies auto settings and blacklist updates', async () => {
    const settings = { enabled: true, targetPeers: 30, inactiveHours: 24, enableIpv6: false, fixedInactiveHours: 12 };
    const response = await server.inject({ method: 'PUT', url: '/api/p2p-fast/auto', headers: { cookie }, payload: settings });
    expect(response.json()).toEqual({ settings });
    expect(peers.updateAutoSettings).toHaveBeenCalledWith(settings, expect.any(AbortSignal));
    expect((await server.inject({ method: 'PUT', url: '/api/p2p-fast/auto', headers: { cookie }, payload: { ...settings, enabled: 'true' } })).statusCode).toBe(400);
    expect((await server.inject({ method: 'DELETE', url: '/api/p2p-fast/auto/blacklist', headers: { cookie } })).json()).toEqual({ blacklistedPeers: 0 });
  });

  it('supports case-insensitive JSON/query binding, quoted numbers and constructor defaults', async () => {
    const added = await server.inject({ method: 'POST', url: '/api/p2p-fast/peers', headers: { cookie }, payload: { Peer: 'case.example:8333' } });
    expect(added.statusCode).toBe(200);
    expect(peers.addPeer).toHaveBeenCalledWith('case.example:8333', expect.any(AbortSignal));
    const probed = await server.inject({ method: 'POST', url: '/api/p2p-fast/peers/probe?Peer=case.example%3A8333', headers: { cookie } });
    expect(probed.statusCode).toBe(200);
    const deleted = await server.inject({ method: 'DELETE', url: '/api/p2p-fast/peers?PEER=case.example%3A8333', headers: { cookie } });
    expect(deleted.statusCode).toBe(200);
    const settings = await server.inject({ method: 'PUT', url: '/api/p2p-fast/auto', headers: { cookie },
      payload: { TargetPeers: '12', INACTIVEHOURS: '6', EnableIpv6: true } });
    expect(settings.statusCode).toBe(200);
    expect(settings.json()).toEqual({ settings: { enabled: false, targetPeers: 12, inactiveHours: 6, enableIpv6: true, fixedInactiveHours: 24 } });
    for (const invalid of [{ Enabled: null }, { EnableIpv6: null }, { FixedInactiveHours: null }, { TargetPeers: '2147483648' }]) {
      expect((await server.inject({ method: 'PUT', url: '/api/p2p-fast/auto', headers: { cookie },
        payload: { TargetPeers: 12, InactiveHours: 6, ...invalid } })).statusCode).toBe(400);
    }
  });

  it('reports persistence failures as server errors instead of input conflicts', async () => {
    const writeFailure = () => Object.assign(new Error('P2P state write failed'), { code: 'ENOSPC' });
    peers.addPeer.mockRejectedValueOnce(writeFailure());
    expect((await server.inject({ method: 'POST', url: '/api/p2p-fast/peers', headers: { cookie }, payload: { peer: 'node.example:8333' } })).statusCode).toBe(500);
    peers.importPeers.mockRejectedValueOnce(writeFailure());
    expect((await server.inject({ method: 'POST', url: '/api/p2p-fast/peers/import', headers: { cookie }, payload: [] })).statusCode).toBe(500);
    peers.updateAutoSettings.mockRejectedValueOnce(writeFailure());
    expect((await server.inject({ method: 'PUT', url: '/api/p2p-fast/auto', headers: { cookie },
      payload: { enabled: false, targetPeers: 12, inactiveHours: 6 } })).statusCode).toBe(500);
    peers.clearBlacklist.mockRejectedValueOnce(writeFailure());
    expect((await server.inject({ method: 'DELETE', url: '/api/p2p-fast/auto/blacklist', headers: { cookie } })).statusCode).toBe(500);
    peers.removePeer.mockRejectedValueOnce(new Error('P2P manager is stopping'));
    expect((await server.inject({ method: 'DELETE', url: '/api/p2p-fast/peers?peer=node.example:8333', headers: { cookie } })).statusCode).toBe(500);
  });
});

describe('P2P management configuration', () => {
  it('disables all management routes without a UUID and rejects invalid UUIDs', async () => {
    const server = new FastifyAdapter().getInstance();
    expect(registerP2pManagement(server, backend(), { get: () => undefined })).toBe(false);
    expect((await server.inject('/p2p-fast-peers')).statusCode).toBe(404);
    expect((await server.inject('/api/p2p-fast/peers')).statusCode).toBe(404);
    await server.close();
    expect(() => registerP2pManagement(new FastifyAdapter().getInstance(), backend(), { get: () => 'bad' } as any)).toThrow('UUID');
  });

  it('keeps the API available with the source fallback page when its HTML asset is absent', async () => {
    const server = new FastifyAdapter().getInstance();
    const missing = jest.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('Missing page'), { code: 'ENOENT' });
    });
    try {
      registerP2pManagement(server, backend(), { get: () => UUID } as any);
      missing.mockRestore();
      const login = await server.inject(`/${UUID}`);
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      expect((await server.inject({ url: '/p2p-fast-peers', headers: { cookie } })).body).toContain('p2p-fast-peers.html asset missing');
      expect((await server.inject({ url: '/api/p2p-fast/peers', headers: { cookie } })).statusCode).toBe(200);
    } finally {
      missing.mockRestore();
      await server.close();
    }
  });

  it.each([UUID.replace(/-/g, ''), `{${UUID}}`, `(${UUID})`, UUID_X])
  ('normalizes the configured Guid representation %s before matching the entry', async configured => {
    const server = new FastifyAdapter().getInstance();
    try {
      expect(registerP2pManagement(server, backend(), { get: key => key === 'P2P_FAST_PEER_UUID' ? configured : undefined } as any)).toBe(true);
      expect((await server.inject(`/${UUID}`)).statusCode).toBe(302);
    } finally { await server.close(); }
  });

  it('cancels a manual probe when its HTTP client disconnects', async () => {
    const server = new FastifyAdapter().getInstance();
    const peers = backend();
    let observed: AbortSignal;
    let started: () => void;
    let cancelled: () => void;
    const probeStarted = new Promise<void>(resolve => { started = resolve; });
    const probeCancelled = new Promise<void>(resolve => { cancelled = resolve; });
    peers.probePeer.mockImplementation((_peer, signal: AbortSignal) => new Promise((_resolve, reject) => {
      observed = signal;
      started();
      signal.addEventListener('abort', () => { cancelled(); reject(new Error('Probe cancelled')); }, { once: true });
    }));
    try {
      registerP2pManagement(server, peers, { get: () => UUID } as any);
      await server.listen({ port: 0, host: '127.0.0.1' });
      const port = (server.server.address() as AddressInfo).port;
      const login = await server.inject(`/${UUID}`);
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      const request = httpRequest({ hostname: '127.0.0.1', port, method: 'POST',
        path: '/api/p2p-fast/peers/probe?peer=node.example:8333', headers: { cookie } });
      request.on('error', () => {});
      request.end();
      await probeStarted;
      request.destroy();
      await probeCancelled;
      expect(observed.aborted).toBe(true);
    } finally { await server.close(); }
  });
});
