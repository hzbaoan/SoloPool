import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BitcoinRpcClient } from './bitcoin-rpc-client';

describe('native Bitcoin RPC transport', () => {
    let server: Server;
    let client: BitcoinRpcClient;
    let handler: (request: any) => any;
    let received: any;
    let authorization: string;
    beforeEach(async () => {
        handler = request => ({ result: request.method === 'submitblock' ? null : 'tip', error: null, id: request.id });
        server = createServer((request, response) => {
            let body = '';
            request.on('data', chunk => { body += chunk; });
            request.on('end', () => {
                received = JSON.parse(body);
                authorization = request.headers.authorization;
                const result = handler(received);
                if (result === undefined) return;
                response.writeHead(result.error ? 500 : 200, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify(result));
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        client = new BitcoinRpcClient({ url: 'http://127.0.0.1', port: (server.address() as AddressInfo).port,
            timeout: 50, user: 'miner', pass: 'secret' });
    });
    afterEach(async () => {
        client.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });
    it('sends JSON-RPC 1.0 with Basic authentication and preserves a null submitblock result', async () => {
        expect(await client.submitblock({ hexdata: 'aabb' })).toBeNull();
        expect(received).toEqual({ jsonrpc: '1.0', id: 1, method: 'submitblock', params: ['aabb'] });
        expect(authorization).toBe(`Basic ${Buffer.from('miner:secret').toString('base64')}`);
    });
    it('propagates Bitcoin Core errors even for HTTP 500', async () => {
        handler = request => ({ result: null, error: { code: -10, message: 'Bitcoin node is in initial block download' }, id: request.id });
        await expect(client.getmininginfo()).rejects.toMatchObject({ code: -10, message: 'Bitcoin node is in initial block download' });
    });
    it('rejects a malformed response envelope', async () => {
        handler = () => ({ result: 'tip', id: 'different' });
        await expect(client.getmininginfo()).rejects.toThrow('response envelope');
    });
    it('ends requests at their deadline', async () => {
        handler = () => undefined;
        await expect(client.getmininginfo()).rejects.toThrow('timed out');
    });
    it('encodes the template request as a positional RPC object', async () => {
        await client.getblocktemplate({ template_request: { rules: ['segwit'] } });
        expect(received.params).toEqual([{ rules: ['segwit'] }]);
    });
    it('requests a serialized header for P2P tip announcements', async () => {
        await client.getblockheader('ab'.repeat(32));
        expect(received).toMatchObject({ method: 'getblockheader', params: ['ab'.repeat(32), false] });
    });
    it('reloads a rotating cookie for each request without reconstructing the client', async () => {
        const directory = await fs.mkdtemp(join(tmpdir(), 'solo-rpc-cookie-'));
        const cookieFile = join(directory, '.cookie');
        client.close();
        client = new BitcoinRpcClient({ url: 'http://127.0.0.1', port: (server.address() as AddressInfo).port,
            timeout: 1000, cookieFile });
        try {
            await fs.writeFile(cookieFile, '__cookie__:first\n');
            await client.getmininginfo();
            expect(authorization).toBe(`Basic ${Buffer.from('__cookie__:first').toString('base64')}`);
            await fs.writeFile(cookieFile, '__cookie__:second\n');
            await client.getmininginfo();
            expect(authorization).toBe(`Basic ${Buffer.from('__cookie__:second').toString('base64')}`);
            await fs.unlink(cookieFile);
            await expect(client.getmininginfo()).rejects.toMatchObject({ code: 'ENOENT' });
        } finally { await fs.rm(directory, { recursive: true, force: true }); }
    });
    it('reports a non-JSON authentication failure as HTTP 401', async () => {
        server.removeAllListeners('request');
        server.on('request', (_request, response) => { response.writeHead(401); response.end('Unauthorized'); });
        await expect(client.getmininginfo()).rejects.toMatchObject({ httpStatus: 401, message: expect.stringContaining('authentication') });
    });
});
