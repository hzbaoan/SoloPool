import { createReadStream, existsSync, promises as fs } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const CONTENT_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.eot': 'application/vnd.ms-fontobject',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/** Serve only files inside the build output; API misses stay JSON 404s. */
export async function registerDashboard(
  server: FastifyInstance,
  root = resolve(process.env.UI_DIST_PATH || 'ui/dist/solo-pool'),
): Promise<boolean> {
  const rootDirectory = resolve(root);
  const indexPath = resolve(rootDirectory, 'index.html');
  if (!existsSync(indexPath)) {
    console.warn(`Dashboard not built at ${root}; API-only mode. Run npm run build:ui.`);
    return false;
  }

  async function sendAsset(request: FastifyRequest, reply: FastifyReply, path: string) {
    let decodedPath: string;
    try { decodedPath = decodeURIComponent(path); }
    catch { return reply.code(400).send({ statusCode: 400, message: 'Invalid asset path' }); }
    if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
      return reply.code(404).send({ statusCode: 404, message: 'Not Found' });
    }

    const segments = decodedPath.split('/');
    if (segments.some(segment => segment.startsWith('.'))) {
      return reply.code(404).send({ statusCode: 404, message: 'Not Found' });
    }
    const filePath = resolve(root, decodedPath);
    const pathFromRoot = relative(root, filePath);
    if (pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
      return reply.code(404).send({ statusCode: 404, message: 'Not Found' });
    }

    let resolvedFile: string;
    let fileSize: number;
    try {
      resolvedFile = await fs.realpath(filePath);
      const pathFromRoot = relative(await fs.realpath(rootDirectory), resolvedFile);
      const info = await fs.stat(resolvedFile);
      if (pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot) ||
          !info.isFile()) {
        return reply.code(404).send({ statusCode: 404, message: 'Not Found' });
      }
      fileSize = info.size;
    } catch {
      return reply.code(404).send({ statusCode: 404, message: 'Not Found' });
    }

    const type = CONTENT_TYPES[extname(resolvedFile)];
    if (!type) return reply.code(404).send({ statusCode: 404, message: 'Not Found' });
    reply.header('Content-Type', type);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Length', fileSize);
    const immutable = /\.[a-f0-9]{16,}\.(js|css)$/.test(resolvedFile);
    reply.header('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');

    if (resolvedFile.endsWith('.html')) return reply.send(createReadStream(resolvedFile));

    reply.header('Vary', 'Accept-Encoding');
    const acceptedEncodings = new Map(String(request.headers['accept-encoding'] || '').split(',').map(item => {
      const [name, ...parameters] = item.trim().toLowerCase().split(';');
      const quality = parameters.find(parameter => parameter.trim().startsWith('q='));
      const value = quality ? Number(quality.slice(2)) : 1;
      return [name, Number.isFinite(value) ? value : 0] as const;
    }));
    const variants = [
      { extension: '.br', encoding: 'br' },
      { extension: '.gz', encoding: 'gzip' },
    ];
    for (const variant of variants) {
      if ((acceptedEncodings.get(variant.encoding) || 0) <= 0) continue;
      try {
        const compressed = resolvedFile + variant.extension;
        const resolvedCompressed = await fs.realpath(compressed);
        const compressedFromRoot = relative(await fs.realpath(rootDirectory), resolvedCompressed);
        const compressedInfo = await fs.stat(resolvedCompressed);
        if (compressedFromRoot !== '..' && !compressedFromRoot.startsWith(`..${sep}`) &&
            !isAbsolute(compressedFromRoot) && compressedInfo.isFile()) {
          reply.header('Content-Encoding', variant.encoding);
          reply.header('Content-Length', compressedInfo.size);
          return reply.send(createReadStream(resolvedCompressed));
        }
      } catch { /* Try the next encoding or send the original file. */ }
    }
    return reply.send(createReadStream(resolvedFile));
  }

  server.get('/', (request, reply) => sendAsset(request, reply, 'index.html'));
  for (const url of ['/app/:address', '/app/:address/:workerName', '/app/:address/:workerName/:workerId']) {
    server.get(url, (request, reply) => sendAsset(request, reply, 'index.html'));
  }
  server.get('/app/*', (request, reply) => sendAsset(request, reply, 'index.html'));
  server.get('/*', (request, reply) => {
    const path = (request.params as Record<string, string>)['*'] || '';
    return sendAsset(request, reply, path);
  });
  return true;
}
