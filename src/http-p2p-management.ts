import type { ConfigService } from '@nestjs/config';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { normalizeUuid } from './utils/uuid';

/** Kept structural so the HTTP adapter can be exercised without opening peer connections. */
export interface P2pManagementBackend {
  getPeers(signal?: AbortSignal): Promise<unknown>;
  getAutoStatus(signal?: AbortSignal): Promise<unknown>;
  updateAutoSettings(settings: {
    enabled: boolean; targetPeers: number; inactiveHours: number;
    enableIpv6: boolean; fixedInactiveHours: number;
  }, signal?: AbortSignal): Promise<unknown>;
  clearBlacklist(signal?: AbortSignal): Promise<unknown>;
  addPeer(peer: string, signal?: AbortSignal): Promise<void>;
  removePeer(peer: string, signal?: AbortSignal): Promise<boolean>;
  importPeers(peers: string[], signal?: AbortSignal): Promise<void>;
  exportManagedPeers(signal?: AbortSignal): Promise<string[]>;
  probePeer(peer: string, signal?: AbortSignal): Promise<number>;
}

const COOKIE_NAME = 'p2p_fast_admin';

/** UUID is an entry credential, exchanged for an HttpOnly session before loading the UI. */
export function registerP2pManagement(
  server: FastifyInstance,
  peers: P2pManagementBackend,
  config: Pick<ConfigService, 'get'>,
): boolean {
  const rawUuid = String(config.get<string>('P2P_FAST_PEER_UUID') ??
    config.get<string>('p2p_fast_peer_uuid') ?? '').trim();
  if (!rawUuid) return false;
  const uuid = normalizeUuid(rawUuid);
  if (!uuid) throw new Error('p2p_fast_peer_uuid must be a UUID when configured');

  const session = randomBytes(32).toString('hex');
  const csrfToken = randomBytes(32).toString('hex');
  let page: string;
  try { page = readFileSync(join(__dirname, 'assets', 'p2p-fast-peers.html'), 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    page = '<html><body><h1>Solo Pool</h1><p>p2p-fast-peers.html asset missing.</p></body></html>';
  }

  function privateResponse(reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  }

  function hasSession(request: FastifyRequest): boolean {
    const values = String(request.headers.cookie || '').split(';')
      .map(item => item.trim()).filter(item => item.startsWith(`${COOKIE_NAME}=`));
    if (values.length !== 1) return false;
    const value = values[0].slice(COOKIE_NAME.length + 1);
    if (!/^[0-9a-f]{64}$/.test(value)) return false;
    return timingSafeEqual(Buffer.from(value, 'ascii'), Buffer.from(session, 'ascii'));
  }

  function hasCsrfToken(request: FastifyRequest): boolean {
    const value = request.headers['x-p2p-csrf-token'];
    return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) &&
      timingSafeEqual(Buffer.from(value, 'ascii'), Buffer.from(csrfToken, 'ascii'));
  }

  async function authorize(request: FastifyRequest, reply: FastifyReply) {
    privateResponse(reply);
    if (!hasSession(request)) return reply.code(401).send();
    if (!['GET', 'HEAD'].includes(request.method)) {
      // SameSite cookies and Fetch Metadata reject cross-site browser mutations.
      const site = request.headers['sec-fetch-site'];
      if (site === 'cross-site') return reply.code(403).send({ error: 'Cross-origin request denied' });
      const origin = request.headers.origin;
      // A token from the authenticated page also proves page access when a proxy
      // rewrites Host or the browser sends an opaque Origin. Do not trust forwarded headers.
      if (origin && !hasCsrfToken(request)) {
        try {
          const parsed = new URL(origin);
          if (!['http:', 'https:'].includes(parsed.protocol) || parsed.host !== request.headers.host) {
            return reply.code(403).send({ error: 'Cross-origin request denied' });
          }
        } catch {
          return reply.code(403).send({ error: 'Cross-origin request denied' });
        }
      }
    }
  }

  function peerValue(value: unknown): string {
    if (typeof value !== 'string' || !value.trim() || value.length > 300) {
      throw new RangeError('peer must be a nonempty endpoint string of at most 300 characters');
    }
    return value;
  }

  // ASP.NET's Web JSON and query binders match names without regard to casing.
  function field(value: unknown, name: string): unknown {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    return Object.entries(value).filter(([key]) => key.toLowerCase() === name.toLowerCase()).pop()?.[1];
  }

  function integer(value: unknown): number {
    if (typeof value === 'string' && /^-?\d+$/.test(value)) value = Number(value);
    return typeof value === 'number' && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647
      ? value : NaN;
  }

  function errorResponse(reply: FastifyReply, error: unknown, conflictStatus = 400) {
    // Persistence failures remain server errors; argument and operation errors use 400/409.
    if (conflictStatus !== 502 && error && typeof error === 'object' && 'code' in error) throw error;
    return reply.code(error instanceof RangeError || error instanceof TypeError ? 400 : conflictStatus)
      .send({ error: error instanceof Error ? error.message : String(error) });
  }

  server.get('/:uuid(^[0-9a-fA-F{}(),xX+\\s-]{32,100}$)', (request, reply) => {
    privateResponse(reply);
    if (normalizeUuid((request.params as { uuid: string }).uuid) !== uuid) {
      return reply.code(404).send();
    }
    const secure = request.protocol === 'https' ||
      String(request.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
    reply.header('Set-Cookie', `${COOKIE_NAME}=${session}; Path=/; Max-Age=43200; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
    return reply.redirect('/p2p-fast-peers', 302);
  });

  server.get('/p2p-fast-peers', (request, reply) => {
    privateResponse(reply);
    if (!hasSession(request)) return reply.code(404).send();
    return reply.type('text/html; charset=utf-8').send(page.replace('__P2P_FAST_CSRF_TOKEN__', csrfToken));
  });

  async function withCancellation<T>(request: FastifyRequest, reply: FastifyReply,
      operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const closed = () => { if (!reply.raw.writableFinished) abort(); };
    request.raw.once('aborted', abort);
    reply.raw.once('close', closed);
    if (request.raw.aborted) abort();
    try { return await operation(controller.signal); }
    finally {
      request.raw.removeListener('aborted', abort);
      reply.raw.removeListener('close', closed);
    }
  }

  const options = { preHandler: authorize };
  server.get('/api/p2p-fast/peers', options, (request, reply) =>
    withCancellation(request, reply, signal => peers.getPeers(signal)));
  server.get('/api/p2p-fast/auto', options, (request, reply) =>
    withCancellation(request, reply, signal => peers.getAutoStatus(signal)));
  server.put('/api/p2p-fast/auto', options, (request, reply) => withCancellation(request, reply, async signal => {
    try {
      const input = request.body;
      const enabled = field(input, 'enabled');
      const enableIpv6 = field(input, 'enableIpv6');
      const fixedInactiveHours = field(input, 'fixedInactiveHours');
      const settings = {
        enabled: enabled === undefined ? false : enabled,
        enableIpv6: enableIpv6 === undefined ? false : enableIpv6,
        targetPeers: integer(field(input, 'targetPeers')),
        inactiveHours: integer(field(input, 'inactiveHours')),
        fixedInactiveHours: fixedInactiveHours === undefined ? 24 : integer(fixedInactiveHours),
      };
      if (!input || typeof input !== 'object' || Array.isArray(input) || typeof settings.enabled !== 'boolean' ||
          typeof settings.enableIpv6 !== 'boolean' || !Number.isInteger(settings.targetPeers) ||
          !Number.isInteger(settings.inactiveHours) || !Number.isInteger(settings.fixedInactiveHours)) {
        throw new RangeError('Invalid P2P auto settings');
      }
      return await peers.updateAutoSettings({
        enabled: settings.enabled, targetPeers: settings.targetPeers, inactiveHours: settings.inactiveHours,
        enableIpv6: settings.enableIpv6, fixedInactiveHours: settings.fixedInactiveHours,
      }, signal);
    } catch (error) { return errorResponse(reply, error); }
  }));
  server.delete('/api/p2p-fast/auto/blacklist', options, (request, reply) => withCancellation(request, reply, async signal => {
    try { return await peers.clearBlacklist(signal); }
    catch (error) { return errorResponse(reply, error); }
  }));
  server.post('/api/p2p-fast/peers', options, (request, reply) => withCancellation(request, reply, async signal => {
    try {
      await peers.addPeer(peerValue(field(request.body, 'peer')), signal);
      return await peers.getPeers(signal);
    } catch (error) { return errorResponse(reply, error, 409); }
  }));
  server.delete('/api/p2p-fast/peers', options, (request, reply) => withCancellation(request, reply, async signal => {
    try {
      if (!await peers.removePeer(peerValue(field(request.query, 'peer')), signal)) {
        return reply.code(404).send({ error: 'Managed peer not found' });
      }
      return await peers.getPeers(signal);
    } catch (error) {
      if (!(error instanceof RangeError || error instanceof TypeError)) throw error;
      return errorResponse(reply, error);
    }
  }));
  server.post('/api/p2p-fast/peers/import', options, (request, reply) => withCancellation(request, reply, async signal => {
    try {
      if (!Array.isArray(request.body) || request.body.length > 128) {
        throw new RangeError('Import must contain an array of at most 128 peer strings');
      }
      await peers.importPeers(request.body.map(peerValue), signal);
      return await peers.getPeers(signal);
    } catch (error) { return errorResponse(reply, error, 409); }
  }));
  server.get('/api/p2p-fast/peers/export', options, (request, reply) => withCancellation(request, reply, async signal => {
    reply.header('Content-Disposition', 'attachment; filename="p2p-fast-peers.json"');
    return reply.type('application/json').send(JSON.stringify(await peers.exportManagedPeers(signal), null, 2));
  }));
  server.post('/api/p2p-fast/peers/probe', options, (request, reply) => withCancellation(request, reply, async signal => {
    try {
      const peer = peerValue(field(request.query, 'peer'));
      return { peer, tcp_ping_ms: await peers.probePeer(peer, signal) };
    } catch (error) { return errorResponse(reply, error, 502); }
  }));
  return true;
}
