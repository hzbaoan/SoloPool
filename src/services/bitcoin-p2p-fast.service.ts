import { Injectable, Optional, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes } from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { type Socket, createConnection } from 'node:net';
import { Subject } from 'rxjs';
import { BitcoinRpcService } from './bitcoin-rpc.service';
import { ipAddressBytes, parseEndpoint } from './bitcoin-p2p-endpoint';
import { type LogFields, PoolLogger } from '../utils/pool-logger';

const PROTOCOL_VERSION = 70016;
const MAX_P2P_PAYLOAD_BYTES = 4 * 1024 * 1024;
// Fixed P2P connection lifecycle timings.
const RECONNECT_DELAY_MS = 3000;
const CONNECT_TIMEOUT_MS = 5000;
const HANDSHAKE_TIMEOUT_MS = 15000;
const PROBE_TIMEOUT_MS = 15000;

export interface BitcoinP2pFastPeerEndpoint {
    host: string;
    port: number;
    display: string;
}

/** Raw P2P header fields. Consumers must still validate the header against their active chain tip. */
export interface BitcoinP2pHeaderAnnouncement {
    peer: string;
    header: Buffer;
    previousBlockHash: string;
    blockHash: string;
    version: number;
    time: number;
    bits: number;
    /** Inferred height anchored when this message was received, before any queued publications. */
    height?: number;
    signal?: AbortSignal;
}

const NETWORK_MAGIC: Record<string, number> = {
    mainnet: 0xd9b4bef9,
    bitcoin: 0xd9b4bef9,
    testnet: 0x0709110b,
    regtest: 0xdab5bffa,
};
const NETWORK_POW_LIMIT: Record<string, bigint> = {
    mainnet: compactTarget(0x1d00ffff),
    bitcoin: compactTarget(0x1d00ffff),
    testnet: compactTarget(0x1d00ffff),
    regtest: compactTarget(0x207fffff),
};

export interface BitcoinP2pPeerEvent {
    peer: string;
    state?: 'connecting' | 'handshaking' | 'connected' | 'failed';
    error?: string;
    tcpConnected?: boolean;
    tcpPingMs?: number;
    latencyMs?: number;
}

@Injectable()
export class BitcoinP2pFastService implements OnModuleDestroy {
    private readonly logger = new PoolLogger('p2p');
    private readonly announcements = new Subject<BitcoinP2pHeaderAnnouncement>();
    public readonly announcements$ = this.announcements.asObservable();
    private readonly events = new Subject<BitcoinP2pPeerEvent>();
    public readonly events$ = this.events.asObservable();
    private readonly fastBlocks = new Subject<string>();
    public readonly fastBlocks$ = this.fastBlocks.asObservable();
    private readonly shutdown = new AbortController();
    private readonly sockets = new Set<Socket>();
    private localTip: { hash: string; height: number };
    private authoritativeTip: { hash: string; height: number };
    private tipHeaderCache: { hash: string; payload?: Buffer; retryAfter: number; pending?: Promise<Buffer> };

    constructor(
        private readonly configService: ConfigService,
        @Optional() private readonly rpc?: BitcoinRpcService,
    ) { setMaxListeners(0, this.shutdown.signal); }

    public setLocalTip(hash: string, height: number): void {
        if (!/^[0-9a-f]{64}$/i.test(hash) || !Number.isSafeInteger(height) || height < 0) return;
        this.localTip = { hash: hash.toLowerCase(), height };
    }

    /** Only headers confirmed by Core are sent back to peers. */
    public setAuthoritativeTip(hash: string, height: number): void {
        if (!/^[0-9a-f]{64}$/i.test(hash) || !Number.isSafeInteger(height) || height < 0) return;
        this.authoritativeTip = { hash: hash.toLowerCase(), height };
    }

    public markFastBlockPublished(peer: string): void {
        this.fastBlocks.next(peer);
    }

    onModuleDestroy(): void {
        this.shutdown.abort();
        for (const socket of this.sockets) socket.destroy();
        this.sockets.clear();
        this.announcements.complete();
        this.events.complete();
        this.fastBlocks.complete();
    }

    public async runPeer(peer: string, signal: AbortSignal): Promise<void> {
        const network = (this.configService.get<string>('NETWORK') || 'mainnet').toLowerCase();
        if (!Object.hasOwn(NETWORK_MAGIC, network)) {
            throw new Error(`Unsupported NETWORK for P2P fast peers: ${network}`);
        }
        const endpoint = parseEndpoint(peer, network, true);
        const target = { ...endpoint, display: peer };
        const linked = new AbortController();
        const abort = () => linked.abort();
        signal.addEventListener('abort', abort, { once: true });
        this.shutdown.signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted || this.shutdown.signal.aborted) linked.abort();
        let nextFailureLog = 0;
        let failures = 0;
        let attempt = 0;
        try {
            while (!linked.signal.aborted) {
                attempt++;
                if (this.logger.isEnabled('debug')) this.logger.debug(attempt === 1 ? 'peer_connecting' : 'peer_reconnecting',
                    { peer, attempt, connect_timeout_ms: CONNECT_TIMEOUT_MS, handshake_timeout_ms: HANDSHAKE_TIMEOUT_MS });
                this.events.next({ peer, state: 'connecting' });
                const diagnostics: LogFields = { phase: 'tcp_connect' };
                try {
                    await this.runPeerSession(target, NETWORK_MAGIC[network], NETWORK_POW_LIMIT[network], linked.signal, diagnostics);
                } catch (error) {
                    if (linked.signal.aborted) break;
                    const message = error instanceof Error ? error.message : String(error);
                    this.events.next({ peer, state: 'failed', error: message });
                    failures++;
                    if (this.logger.isEnabled('debug') && performance.now() >= nextFailureLog) {
                        this.logger.debug('peer_session_failed', { peer, error: message, error_code: error?.code,
                            ...diagnostics, failures_since_last_log: failures, retry_ms: RECONNECT_DELAY_MS, attempt });
                        failures = 0;
                        nextFailureLog = performance.now() + 60000;
                    }
                }
                await delay(RECONNECT_DELAY_MS, linked.signal);
            }
        } finally {
            this.logger.debug('peer_stopped', { peer, attempts: attempt });
            signal.removeEventListener('abort', abort);
            this.shutdown.signal.removeEventListener('abort', abort);
        }
    }

    public async probePeer(peer: string, signal: AbortSignal): Promise<number> {
        const network = (this.configService.get<string>('NETWORK') || 'mainnet').toLowerCase();
        const endpoint = parseEndpoint(peer, network, false);
        if (signal.aborted || this.shutdown.signal.aborted) throw new Error('P2P probe cancelled');
        const started = performance.now();
        const socket = createConnection(endpoint);
        this.sockets.add(socket);
        try {
            return await new Promise<number>((resolve, reject) => {
                let settled = false;
                const abort = () => finish(new Error('P2P probe cancelled'));
                const timer = setTimeout(() => finish(new Error('TCP connect timed out after 15 seconds')), PROBE_TIMEOUT_MS);
                const finish = (error?: Error) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    signal.removeEventListener('abort', abort);
                    this.shutdown.signal.removeEventListener('abort', abort);
                    if (error) reject(error); else resolve(performance.now() - started);
                    socket.destroy();
                };
                signal.addEventListener('abort', abort, { once: true });
                this.shutdown.signal.addEventListener('abort', abort, { once: true });
                socket.once('connect', () => finish());
                socket.once('error', error => finish(error));
            });
        } finally {
            this.sockets.delete(socket);
        }
    }

    private async getTipHeaderPayload(hash: string): Promise<Buffer | undefined> {
        if (!this.rpc) return undefined;
        const cached = this.tipHeaderCache;
        if (cached?.hash === hash) {
            if (cached.pending) return cached.pending;
            if (cached.payload || performance.now() < cached.retryAfter) return cached.payload;
        }
        const entry: typeof this.tipHeaderCache = { hash, retryAfter: 0 };
        this.tipHeaderCache = entry;
        entry.pending = (async () => {
            try {
                const hex = await this.rpc.getBlockHeader(hash);
                if (!/^[0-9a-f]{160}$/i.test(hex)) throw new Error('Core tip header must contain exactly 80 bytes');
                const header = Buffer.from(hex, 'hex');
                if (parseBitcoinP2pHeader(header).blockHash !== hash) throw new Error('Core tip header hash mismatch');
                entry.payload = Buffer.concat([Buffer.from([1]), header, Buffer.from([0])]);
                return entry.payload;
            } catch (error) {
                this.logger.debug('tip_header_fetch_deferred', { hash, error: error.message, retry_ms: 5000 });
                entry.retryAfter = performance.now() + 5000;
                return undefined;
            } finally { entry.pending = undefined; }
        })();
        return entry.pending;
    }

    private runPeerSession(peer: BitcoinP2pFastPeerEndpoint, magic: number, powLimit: bigint,
        signal: AbortSignal, diagnostics: LogFields = {}): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            if (signal.aborted) { resolve(); return; }
            const socket = createConnection({ host: peer.host, port: peer.port });
            const session = new AbortController();
            this.sockets.add(socket);
            socket.setNoDelay(true);
            const started = performance.now();
            let sentVerack = false;
            let ready = false;
            let settled = false;
            let lastRequestedLocator = '';
            let lastHeaderRequestAt = 0;
            let lastSentTip = '';
            let forceTip = true;
            let tipBusy = false;
            let handshakeTimer: NodeJS.Timeout;
            let handshakeDeadline = 0;
            let tipTimer: NodeJS.Timeout;
            let incoming = Promise.resolve();
            let peerVersion: LogFields = {};
            const writeTimers = new Set<NodeJS.Timeout>();
            const connectTimer = setTimeout(() => fail(new Error(`P2P TCP connect to ${peer.display} timed out after 5 seconds`)), CONNECT_TIMEOUT_MS);
            const finish = (error?: Error) => {
                if (settled) return;
                settled = true;
                session.abort();
                clearTimeout(connectTimer);
                clearTimeout(handshakeTimer);
                clearInterval(tipTimer);
                for (const timer of writeTimers) clearTimeout(timer);
                signal.removeEventListener('abort', abort);
                this.sockets.delete(socket);
                diagnostics.duration_ms = Math.round(performance.now() - started);
                this.logger.debug('peer_session_closed', { peer: peer.display,
                    ...diagnostics, error: error?.message,
                    cancelled: signal.aborted });
                socket.destroy();
                if (error && !signal.aborted) reject(error); else resolve();
            };
            const fail = (error: Error) => finish(error);
            const abort = () => finish();
            const send = (command: string, payload: Buffer = Buffer.alloc(0)): Promise<void> => {
                if (settled || signal.aborted) return Promise.resolve();
                // Each write contains one complete frame; Node preserves their order.
                return new Promise<void>((written, writeFailed) => {
                    const timer = setTimeout(() => {
                        writeTimers.delete(timer);
                        const error = new Error('P2P socket write timed out after 5 seconds');
                        writeFailed(error);
                        fail(error);
                    }, 5000);
                    writeTimers.add(timer);
                    socket.write(createBitcoinP2pMessage(command, payload, magic), error => {
                        clearTimeout(timer);
                        writeTimers.delete(timer);
                        if (error) { writeFailed(error); fail(error); } else written();
                    });
                });
            };
            const armHandshakeTimeout = () => {
                if (ready || settled || !handshakeDeadline) return;
                const timedOut = () => fail(new Error(
                    `P2P handshake with ${peer.display} timed out waiting for ${sentVerack ? 'verack' : 'version'} after 15 seconds`));
                const remaining = handshakeDeadline - performance.now();
                if (remaining <= 0) timedOut();
                else handshakeTimer = setTimeout(timedOut, remaining);
            };
            // Complete handshake writes before reading the next frame. Pause this
            // socket while its ordered handlers run; tip RPC work stays independent.
            const queueIncoming = (handle: () => void | Promise<void>) => {
                socket.pause();
                incoming = incoming.then(async () => {
                    if (settled || signal.aborted) return;
                    clearTimeout(handshakeTimer);
                    await handle();
                    armHandshakeTimeout();
                }).catch(fail);
                const tail = incoming;
                void tail.then(() => {
                    if (tail === incoming && !settled && !signal.aborted) socket.resume();
                });
            };
            const maintainTip = async () => {
                if (tipBusy || !ready || settled || signal.aborted) return;
                tipBusy = true;
                try {
                    while (!settled && !signal.aborted) {
                        const tip = this.authoritativeTip;
                        if (!tip || (!forceTip && tip.hash === lastSentTip)) break;
                        // A getheaders received during the RPC remains pending for the next iteration.
                        forceTip = false;
                        const payload = await this.getTipHeaderPayload(tip.hash);
                        if (settled || signal.aborted) break;
                        if (this.authoritativeTip?.hash !== tip.hash) continue;
                        if (!payload) { forceTip = true; break; }
                        await send('headers', payload);
                        lastSentTip = tip.hash;
                        this.logger.debug('tip_header_announced', { peer: peer.display, hash: tip.hash, height: tip.height });
                    }
                } catch (error) { fail(error); }
                finally { tipBusy = false; }
            };
            const becomeReady = async () => {
                if (ready) return;
                await send('sendcmpct', buildSendCompactBlock());
                await send('sendheaders');
                if (settled || signal.aborted) return;
                ready = true;
                diagnostics.phase = 'ready';
                if (this.logger.isEnabled('debug')) this.logger.debug('peer_ready', { peer: peer.display, ...peerVersion,
                    local_height: this.localTip?.height, handshake_ms: Math.round(performance.now() - started) });
                this.events.next({ peer: peer.display, state: 'connected' });
                tipTimer = setInterval(() => { void maintainTip(); }, 2000);
                void maintainTip();
            };
            const announce = (header: BitcoinP2pHeaderAnnouncement, height = this.localTip ? this.localTip.height + 1 : undefined,
                command = 'headers') => {
                if (!ready) return;
                // Reject invalid work without dropping the peer session.
                // This header was parsed locally; reuse its hash while jobs independently verify it again.
                const target = p2pProofOfWorkTarget(header.bits, powLimit);
                if (target === undefined || BigInt(`0x${header.blockHash}`) > target ||
                    (height !== undefined && height > 0xffffffff)) {
                    this.logger.debug('header_rejected', { peer: peer.display, command, hash: header.blockHash,
                        reason: target === undefined ? 'invalid_target' : height > 0xffffffff ? 'invalid_height' : 'invalid_pow' });
                    return;
                }
                this.announcements.next({ ...header, height, signal: session.signal });
                if (this.logger.isEnabled('debug')) this.logger.debug('header_received', { peer: peer.display, command, height,
                    hash: header.blockHash, previous_hash: header.previousBlockHash });
            };
            const decoder = new BitcoinP2pStreamDecoder(magic, (command, payload) => queueIncoming(async () => {
                diagnostics.last_command = command;
                if (command === 'version') {
                    if (this.logger.isEnabled('debug')) {
                        peerVersion = peerVersionFields(payload);
                        this.logger.debug('peer_version_received', { peer: peer.display, ...peerVersion });
                    }
                    if (!sentVerack) { await send('verack'); sentVerack = true; diagnostics.phase = 'awaiting_verack'; }
                } else if (command === 'verack') {
                    await becomeReady();
                } else if (command === 'ping' && payload.length >= 8) {
                    await send('pong', payload.subarray(0, 8));
                } else if (ready && command === 'headers') {
                    const height = this.localTip ? this.localTip.height + 1 : undefined;
                    const headers = parseHeadersMessage(payload, peer.display);
                    for (const [index, header] of headers.entries()) {
                        announce(header, height === undefined ? undefined : height + index);
                    }
                    if (this.logger.isEnabled('debug')) this.logger.debug('headers_received', { peer: peer.display, count: headers.length });
                } else if (ready && command === 'getheaders' && isValidGetHeadersPayload(payload)) {
                    forceTip = true;
                    void maintainTip();
                } else if (ready && command === 'inv') {
                    const tip = this.localTip;
                    if (tip && containsUnknownBlockInventory(payload, tip.hash) &&
                        (tip.hash !== lastRequestedLocator || performance.now() - lastHeaderRequestAt >= 5000)) {
                        await send('getheaders', buildGetHeadersPayload(tip.hash));
                        this.logger.debug('headers_requested', { peer: peer.display, reason: 'unknown_block_inventory',
                            locator: tip.hash, local_height: tip.height });
                        lastRequestedLocator = tip.hash;
                        lastHeaderRequestAt = performance.now();
                    }
                }
            }), (command, header) => queueIncoming(() => {
                diagnostics.last_command = command;
                if (ready) announce(parseBitcoinP2pHeader(header, peer.display), undefined, command);
            }));
            signal.addEventListener('abort', abort, { once: true });
            socket.once('connect', () => {
                if (settled || signal.aborted) return;
                clearTimeout(connectTimer);
                const latencyMs = performance.now() - started;
                diagnostics.phase = 'awaiting_version';
                this.logger.debug('peer_tcp_connected', { peer: peer.display, tcp_ms: Math.round(latencyMs) });
                this.events.next({ peer: peer.display, tcpConnected: true, tcpPingMs: latencyMs, latencyMs });
                if (settled || signal.aborted) return;
                this.events.next({ peer: peer.display, state: 'handshaking' });
                if (settled || signal.aborted) return;
                queueIncoming(async () => {
                    await send('version', buildVersionPayload(this.localTip?.height || 0,
                        { host: socket.remoteAddress, port: socket.remotePort }));
                    handshakeDeadline = performance.now() + HANDSHAKE_TIMEOUT_MS;
                });
            });
            socket.on('data', (chunk: Buffer) => {
                try { decoder.push(chunk); } catch (error) { fail(error); }
            });
            socket.on('error', fail);
            socket.once('close', () => finish(signal.aborted ? undefined : new Error('P2P stream closed')));
        });
    }
}

/** Diagnostic extraction only: malformed version metadata must not change handshake behavior. */
function peerVersionFields(payload: Buffer): LogFields {
    const fields: LogFields = {};
    if (payload.length >= 4) fields.protocol_version = payload.readInt32LE(0);
    try {
        if (payload.length < 80) return fields;
        const length = readCompactSize(payload, 80);
        if (length.value > 256n) return fields;
        const end = length.offset + Number(length.value);
        if (end + 4 > payload.length) return fields;
        fields.ua = payload.subarray(length.offset, end).toString('utf8');
        fields.start_height = payload.readInt32LE(end);
    } catch { /* The decoder and existing session rules remain authoritative. */ }
    return fields;
}

/** Retains only 80 bytes of block bodies and announces the header while the body drains. */
export class BitcoinP2pStreamDecoder {
    private readonly frameHeader = Buffer.alloc(24);
    private headerOffset = 0;
    private command = '';
    private payloadLength = 0;
    private payloadOffset = 0;
    private payload: Buffer;
    private early = false;

    constructor(private readonly magic: number,
        private readonly onMessage: (command: string, payload: Buffer) => void,
        private readonly onBlockHeader: (command: string, header: Buffer) => void) {}

    push(chunk: Buffer): void {
        let offset = 0;
        while (offset < chunk.length) {
            if (this.headerOffset < 24) {
                const count = Math.min(24 - this.headerOffset, chunk.length - offset);
                chunk.copy(this.frameHeader, this.headerOffset, offset, offset + count);
                this.headerOffset += count;
                offset += count;
                if (this.headerOffset < 24) continue;
                if (this.frameHeader.readUInt32LE(0) !== (this.magic >>> 0)) throw new Error('invalid P2P network magic');
                this.command = readCommand(this.frameHeader.subarray(4, 16));
                this.payloadLength = this.frameHeader.readUInt32LE(16);
                if (this.payloadLength > MAX_P2P_PAYLOAD_BYTES) throw new Error('P2P message is too large');
                const block = this.command === 'block' || this.command === 'cmpctblock';
                this.payload = Buffer.allocUnsafe(block ? Math.min(80, this.payloadLength) : this.payloadLength);
                this.payloadOffset = 0;
                this.early = false;
                if (this.payloadLength === 0) this.complete();
            }
            if (this.headerOffset !== 24) continue;
            const count = Math.min(this.payloadLength - this.payloadOffset, chunk.length - offset);
            if (this.payloadOffset < this.payload.length) {
                chunk.copy(this.payload, this.payloadOffset, offset,
                    offset + Math.min(count, this.payload.length - this.payloadOffset));
            }
            this.payloadOffset += count;
            offset += count;
            if (!this.early && this.payload.length === 80 && this.payloadOffset >= 80 &&
                (this.command === 'block' || this.command === 'cmpctblock')) {
                this.early = true;
                this.onBlockHeader(this.command, this.payload);
            }
            if (this.payloadOffset === this.payloadLength) this.complete();
        }
    }

    private complete(): void {
        // Fast peers only need the header; drain block bodies without hashing them.
        // Header PoW and active-tip checks remain independent of payload checksums.
        this.onMessage(this.command, this.payload);
        this.headerOffset = 0;
    }
}

export function isValidGetHeadersPayload(payload: Buffer): boolean {
    try {
        if (payload.length < 4) return false;
        const count = readCompactSize(payload, 4);
        return count.value > 0n && count.value <= 101n &&
            payload.length === count.offset + Number(count.value) * 32 + 32;
    } catch { return false; }
}

export function createBitcoinP2pMessage(command: string, payload: Buffer, magic: number): Buffer {
    if (!/^[\x20-\x7e]{1,12}$/.test(command)) throw new Error('Invalid Bitcoin P2P command');
    if (payload.length > MAX_P2P_PAYLOAD_BYTES) throw new Error('P2P message is too large');
    const message = Buffer.allocUnsafe(24 + payload.length);
    message.writeUInt32LE(magic >>> 0, 0);
    message.fill(0, 4, 16);
    message.write(command, 4, 'ascii');
    message.writeUInt32LE(payload.length, 16);
    doubleSha256(payload).copy(message, 20, 0, 4);
    payload.copy(message, 24);
    return message;
}

/** Fast-peer framing checks only; incoming payload checksums are intentionally skipped. */
export function parseBitcoinP2pFrame(frame: Buffer, expectedMagic: number): { command: string; payload: Buffer } {
    if (frame.length < 24) throw new Error('short Bitcoin P2P frame');
    if (frame.readUInt32LE(0) !== (expectedMagic >>> 0)) throw new Error('invalid P2P network magic');
    const command = readCommand(frame.subarray(4, 16));
    const payloadLength = frame.readUInt32LE(16);
    if (payloadLength > MAX_P2P_PAYLOAD_BYTES) throw new Error('P2P message is too large');
    if (frame.length !== 24 + payloadLength) throw new Error('invalid P2P frame length');
    const payload = frame.subarray(24);
    return { command, payload };
}

export function parseBitcoinP2pHeader(header: Buffer, peer = ''): BitcoinP2pHeaderAnnouncement {
    if (header.length !== 80) throw new Error('Bitcoin block header must be exactly 80 bytes');
    const previousBlockHash = Buffer.from(header.subarray(4, 36)).reverse().toString('hex');
    const blockHash = Buffer.from(doubleSha256(header)).reverse().toString('hex');
    return {
        peer,
        header: Buffer.from(header),
        previousBlockHash,
        blockHash,
        version: header.readUInt32LE(0),
        time: header.readUInt32LE(68),
        bits: header.readUInt32LE(72),
    };
}

export function hasValidP2pProofOfWork(header: Buffer, powLimit: bigint): boolean {
    if (header.length !== 80) return false;
    const target = p2pProofOfWorkTarget(header.readUInt32LE(72), powLimit);
    if (target === undefined) return false;
    const hash = BigInt(`0x${Buffer.from(doubleSha256(header)).reverse().toString('hex')}`);
    return hash <= target;
}

function p2pProofOfWorkTarget(bits: number, powLimit: bigint): bigint | undefined {
    const size = bits >>> 24;
    const mantissa = bits & 0x007fffff;
    if ((bits & 0x00800000) !== 0 || mantissa === 0 || size > 34) return undefined;
    const target = compactTarget(bits);
    return target > 0n && target <= powLimit && target < (1n << 256n) ? target : undefined;
}

export function parseHeadersMessage(payload: Buffer, peer = ''): BitcoinP2pHeaderAnnouncement[] {
    let offset = 0;
    const count = readCompactSize(payload, offset);
    offset = count.offset;
    if (count.value > 2000n) throw new Error('Bitcoin headers message exceeds 2000 headers');
    const announcements: BitcoinP2pHeaderAnnouncement[] = [];
    for (let index = 0; index < Number(count.value); index++) {
        if (offset + 80 > payload.length) throw new Error('truncated Bitcoin headers message');
        const announcement = parseBitcoinP2pHeader(payload.subarray(offset, offset + 80), peer);
        offset += 80;
        const transactionCount = readCompactSize(payload, offset);
        offset = transactionCount.offset;
        if (transactionCount.value !== 0n) throw new Error('Bitcoin headers transaction count must be zero');
        if (index > 0 && announcement.previousBlockHash !== announcements[index - 1].blockHash) {
            throw new Error('Bitcoin headers message is not a linked sequence');
        }
        announcements.push(announcement);
    }
    if (offset !== payload.length) throw new Error('trailing bytes in Bitcoin headers message');
    return announcements;
}

export function readCompactSize(buffer: Buffer, start: number): { value: bigint; offset: number } {
    if (start >= buffer.length) throw new Error('truncated CompactSize integer');
    const prefix = buffer[start];
    if (prefix < 0xfd) return { value: BigInt(prefix), offset: start + 1 };
    const length = prefix === 0xfd ? 2 : prefix === 0xfe ? 4 : 8;
    if (start + 1 + length > buffer.length) throw new Error('truncated CompactSize integer');
    let value: bigint;
    if (length === 2) value = BigInt(buffer.readUInt16LE(start + 1));
    else if (length === 4) value = BigInt(buffer.readUInt32LE(start + 1));
    else value = buffer.readBigUInt64LE(start + 1);
    if ((prefix === 0xfd && value < 0xfdn) ||
        (prefix === 0xfe && value <= 0xffffn) ||
        (prefix === 0xff && value <= 0xffffffffn)) {
        throw new Error('noncanonical CompactSize integer');
    }
    return { value, offset: start + 1 + length };
}

export function buildVersionPayload(startHeight: number, remote?: { host: string; port: number }): Buffer {
    const payload = Buffer.alloc(4 + 8 + 8 + 26 + 26 + 8 + 1 + 15 + 4 + 1);
    let offset = 0;
    payload.writeInt32LE(PROTOCOL_VERSION, offset); offset += 4;
    payload.writeBigUInt64LE(1033n, offset); offset += 8; // Network, witness and limited network support.
    payload.writeBigInt64LE(BigInt(Math.floor(Date.now() / 1000)), offset); offset += 8;
    offset = writeNetworkAddress(payload, offset, remote?.port || 0, remote?.host);
    offset = writeNetworkAddress(payload, offset, 0);
    randomBytes(8).copy(payload, offset); offset += 8;
    payload[offset++] = 15;
    payload.write('/solo-pool:1.0/', offset, 'ascii'); offset += 15;
    payload.writeInt32LE(startHeight, offset); offset += 4;
    payload[offset] = 0;
    return payload;
}

function buildGetHeadersPayload(locatorHash: string): Buffer {
    const payload = Buffer.alloc(4 + 1 + 32 + 32);
    payload.writeInt32LE(PROTOCOL_VERSION, 0);
    payload[4] = 1;
    Buffer.from(locatorHash, 'hex').reverse().copy(payload, 5);
    return payload;
}

function containsUnknownBlockInventory(payload: Buffer, localTipHash: string): boolean {
    try {
    let offset = 0;
    const count = readCompactSize(payload, offset);
    offset = count.offset;
    if (count.value > 50000n) throw new Error('Bitcoin inv message exceeds 50000 entries');
    const tip = Buffer.from(localTipHash, 'hex').reverse();
    let hasNewBlock = false;
    for (let index = 0; index < Number(count.value); index++) {
        if (offset + 36 > payload.length) throw new Error('truncated Bitcoin inv message');
        const type = payload.readUInt32LE(offset);
        offset += 4;
        const hash = payload.subarray(offset, offset + 32);
        offset += 32;
        const baseType = type & ~0x40000000;
        if ((baseType === 2 || baseType === 4) && !hash.equals(tip)) hasNewBlock = true;
    }
    if (offset !== payload.length) throw new Error('trailing bytes in Bitcoin inv message');
    return hasNewBlock;
    } catch { return false; }
}

function writeNetworkAddress(buffer: Buffer, offset: number, port: number, host = '127.0.0.1'): number {
    buffer.writeBigUInt64LE(9n, offset); offset += 8;
    const address = ipAddressBytes(host);
    if (address.length === 4) {
        buffer.fill(0, offset, offset + 10); offset += 10;
        buffer.writeUInt16BE(0xffff, offset); offset += 2;
    }
    address.copy(buffer, offset); offset += address.length;
    buffer.writeUInt16BE(port, offset); offset += 2;
    return offset;
}

function buildSendCompactBlock(): Buffer {
    const payload = Buffer.alloc(9);
    payload[0] = 1; // Announce compact blocks.
    payload.writeBigUInt64LE(2n, 1); // Witness compact block format.
    return payload;
}

function readCommand(bytes: Buffer): string {
    const zero = bytes.indexOf(0);
    const end = zero < 0 ? bytes.length : zero;
    if (zero >= 0 && bytes.subarray(zero).some(byte => byte !== 0)) throw new Error('invalid P2P command padding');
    if (end === 0 || bytes.subarray(0, end).some(byte => byte < 0x20 || byte > 0x7e)) throw new Error('invalid P2P command');
    const command = bytes.subarray(0, end).toString('ascii');
    return command;
}

function doubleSha256(value: Buffer): Buffer {
    const first = createHash('sha256').update(value).digest();
    return createHash('sha256').update(first).digest();
}

function compactTarget(bits: number): bigint {
    const size = bits >>> 24;
    const mantissa = bits & 0x007fffff;
    return size <= 3
        ? BigInt(mantissa) >> (8n * BigInt(3 - size))
        : BigInt(mantissa) << (8n * BigInt(size - 3));
}

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
        if (signal.aborted) { resolve(); return; }
        const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
        const timer = setTimeout(finish, milliseconds);
        signal.addEventListener('abort', finish, { once: true });
    });
}
