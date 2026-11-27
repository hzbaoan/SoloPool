import * as http from 'node:http';
import * as https from 'node:https';
import { promises as fs } from 'node:fs';
import type { IBlockTemplate } from '../models/bitcoin-rpc/IBlockTemplate';
import type { IMiningInfo } from '../models/bitcoin-rpc/IMiningInfo';

export class BitcoinRpcError extends Error {
    constructor(message: string, public readonly code?: number, public readonly httpStatus?: number) { super(message); }
}

/** Bitcoin Core RPC operations, with one reusable HTTP connection pool. */
export class BitcoinRpcClient {
    private readonly url: URL;
    private readonly agent: http.Agent | https.Agent;
    private readonly authorization: string;
    private sequence = 0;
    private readonly timeout: number;
    private readonly cookieFile?: string;

    constructor(options: { url: string; port: number; timeout: number; user?: string; pass?: string; cookieFile?: string }) {
        this.url = new URL(options.url);
        if (!['http:', 'https:'].includes(this.url.protocol)) throw new Error('Bitcoin RPC requires HTTP or HTTPS');
        this.url.port = String(options.port);
        const user = options.user || decodeURIComponent(this.url.username);
        const pass = options.pass || decodeURIComponent(this.url.password);
        this.authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
        this.cookieFile = options.cookieFile;
        this.url.username = '';
        this.url.password = '';
        this.timeout = Number.isFinite(options.timeout) && options.timeout > 0 ? options.timeout : 10000;
        const Agent = this.url.protocol === 'https:' ? https.Agent : http.Agent;
        this.agent = new Agent({ keepAlive: true, maxSockets: 4, maxFreeSockets: 2 });
    }

    private async call<T>(method: string, params: unknown[] = [], timeoutMs = this.timeout, retryCookie = true): Promise<T> {
        let authorization = this.authorization;
        if (this.cookieFile) {
            const cookie = (await fs.readFile(this.cookieFile, 'utf8')).trim();
            if (cookie.indexOf(':') < 1) throw new BitcoinRpcError('Invalid Bitcoin RPC cookie');
            authorization = `Basic ${Buffer.from(cookie).toString('base64')}`;
        }
        const id = ++this.sequence;
        const payload = JSON.stringify({ jsonrpc: '1.0', id, method, params });
        const transport = this.url.protocol === 'https:' ? https : http;
        return new Promise<T>((resolve, reject) => {
            let finished = false;
            let deadline: NodeJS.Timeout;
            const finish = (error?: Error, value?: T) => {
                if (finished) return;
                finished = true;
                clearTimeout(deadline);
                if (error) reject(error); else resolve(value);
            };
            const request = transport.request(this.url, { method: 'POST', agent: this.agent,
                headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
                    Authorization: authorization },
            }, response => {
                const chunks: Buffer[] = [];
                let size = 0;
                response.on('data', (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > 32 * 1024 * 1024) {
                        request.destroy(new BitcoinRpcError('Bitcoin RPC response exceeds 32 MiB'));
                        return;
                    }
                    chunks.push(chunk);
                });
                response.on('error', error => finish(error));
                response.on('end', () => {
                    if (finished) return;
                    if (response.statusCode === 401) {
                        finish(new BitcoinRpcError('Bitcoin RPC authentication failed (HTTP 401)', undefined, 401));
                        return;
                    }
                    let body: unknown;
                    try { body = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); }
                    catch {
                        finish(new BitcoinRpcError(response.statusCode === 200 ? 'Invalid Bitcoin RPC JSON response' :
                            `Bitcoin RPC HTTP status ${response.statusCode}`, undefined, response.statusCode));
                        return;
                    }
                    if (!body || typeof body !== 'object' || Array.isArray(body)) {
                        finish(new BitcoinRpcError('Invalid Bitcoin RPC response envelope'));
                    } else {
                        const envelope = body as Record<string, unknown>;
                        if (envelope.error) {
                            const details = typeof envelope.error === 'object' && envelope.error !== null && !Array.isArray(envelope.error)
                            ? envelope.error as Record<string, unknown>
                            : {};
                            finish(new BitcoinRpcError(String(details.message || 'Bitcoin RPC error'),
                                typeof details.code === 'number' ? details.code : undefined));
                        } else if (response.statusCode !== 200) {
                            finish(new BitcoinRpcError(`Bitcoin RPC HTTP status ${response.statusCode}`));
                        } else if (envelope.id !== id || !Object.hasOwn(envelope, 'result')) {
                            finish(new BitcoinRpcError('Invalid Bitcoin RPC response envelope'));
                        } else { finish(undefined, envelope.result as T); }
                    }
                });
            });
            request.on('error', error => finish(error));
            deadline = setTimeout(() => request.destroy(new BitcoinRpcError('Bitcoin RPC request timed out')), timeoutMs);
            request.end(payload);
        }).catch(error => {
            if (this.cookieFile && retryCookie && error.httpStatus === 401) {
                return this.call<T>(method, params, timeoutMs, false);
            }
            throw error;
        });
    }

    getmininginfo(): Promise<IMiningInfo> { return this.call('getmininginfo'); }
    getblockchaininfo(): Promise<{ chain: string; blocks: number; headers: number; bestblockhash: string; initialblockdownload: boolean }> {
        return this.call('getblockchaininfo');
    }
    getblockhash(height: number): Promise<string> { return this.call('getblockhash', [height]); }
    getblockstatus(hash: string): Promise<{ hash: string; height: number; confirmations: number }> {
        return this.call('getblockheader', [hash, true]);
    }
    getblockheader(hash: string, timeoutMs = 3000): Promise<string> {
        return this.call('getblockheader', [hash, false], timeoutMs);
    }
    getblocktemplate(options: { template_request: object }, timeoutMs?: number): Promise<IBlockTemplate> {
        return this.call('getblocktemplate', [options.template_request], timeoutMs);
    }
    submitblock(options: { hexdata: string }): Promise<string | null> { return this.call('submitblock', [options.hexdata]); }
    close() { this.agent.destroy(); }
}
