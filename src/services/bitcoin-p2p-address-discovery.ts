import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { buildVersionPayload, createBitcoinP2pMessage } from './bitcoin-p2p-fast.service';
import {
    formatIpAddress, isIpv4MappedAddress, isIpv6PeerEndpoint,
    parseEndpoint, tryNormalizePublicEndpoint,
} from './bitcoin-p2p-endpoint';

export interface AutoPeerCandidate {
    peer: string;
    pingMs: number | null;
    addressTimeMs: number;
    sourcePriority: number;
}

const MAX_CANDIDATES = 4096;
const MAX_ADDRESSES = 1000;
const DAY_MS = 86_400_000;
const DNS_SEEDS = [
    'seed.bitcoin.sipa.be', 'dnsseed.bluematt.me', 'seed.bitcoin.jonasschnelli.ch',
    'seed.btc.petertodd.net', 'seed.bitcoin.sprovoost.nl', 'dnsseed.emzy.de',
    'seed.bitcoin.wiz.biz', 'seed.mainnet.achownodes.xyz',
];
const NETWORK_MAGIC: Record<string, number> = {
    mainnet: 0xd9b4bef9, bitcoin: 0xd9b4bef9, regtest: 0xdab5bffa, testnet: 0x0709110b,
};

function abortError(signal: AbortSignal): Error {
    if (signal.reason instanceof Error) return signal.reason;
    const error = new Error('P2P address discovery aborted');
    error.name = 'AbortError';
    return error;
}

function throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) throw abortError(signal);
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(abortError(signal));
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(abortError(signal));
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
}

function shuffled<T>(values: T[]): T[] {
    for (let index = values.length - 1; index > 0; index--) {
        const other = Math.floor(Math.random() * (index + 1));
        [values[index], values[other]] = [values[other], values[index]];
    }
    return values;
}

function readCompactSize(bytes: Buffer, pos: number): { value: bigint; pos: number } {
    if (pos >= bytes.length) throw new Error('Truncated CompactSize');
    const prefix = bytes[pos++];
    if (prefix < 253) return { value: BigInt(prefix), pos };
    const length = prefix === 253 ? 2 : prefix === 254 ? 4 : 8;
    if (bytes.length - pos < length) throw new Error('Truncated CompactSize');
    const value = length === 2 ? BigInt(bytes.readUInt16LE(pos)) :
        length === 4 ? BigInt(bytes.readUInt32LE(pos)) : bytes.readBigUInt64LE(pos);
    if ((length === 2 && value < 253n) || (length === 4 && value <= 65535n) ||
        (length === 8 && value <= 0xffffffffn)) throw new Error('Noncanonical CompactSize');
    return { value, pos: pos + length };
}

/** Parse the complete message before returning any candidates, so malformed tails cannot poison the cache. */
export function parseP2pAddresses(command: string, payload: Buffer, nowMs = Date.now()): AutoPeerCandidate[] {
    if (command !== 'addr' && command !== 'addrv2') throw new Error('Unsupported address message');
    let { value: count, pos } = readCompactSize(payload, 0);
    if (count > BigInt(MAX_ADDRESSES)) throw new Error('Too many discovery addresses');
    const parsed = new Map<string, AutoPeerCandidate>();
    for (let index = 0n; index < count; index++) {
        if (payload.length - pos < 4) throw new Error('Truncated discovery address time');
        let addressTimeMs = payload.readUInt32LE(pos) * 1000;
        pos += 4;
        let services: bigint;
        let address: Buffer;
        if (command === 'addrv2') {
            ({ value: services, pos } = readCompactSize(payload, pos));
            if (pos >= payload.length) throw new Error('Truncated discovery address network');
            const network = payload[pos++];
            let length: bigint;
            ({ value: length, pos } = readCompactSize(payload, pos));
            if (length > 512n || payload.length - pos < Number(length) + 2) throw new Error('Invalid discovery address length');
            address = payload.subarray(pos, pos + Number(length));
            pos += Number(length);
            if ((network === 1 && length !== 4n) || (network === 2 && length !== 16n)) {
                throw new Error('Invalid discovery network address length');
            }
            if ((network !== 1 && network !== 2) || (network === 2 && isIpv4MappedAddress(address))) address = Buffer.alloc(0);
        } else {
            if (payload.length - pos < 26) throw new Error('Truncated discovery address');
            services = payload.readBigUInt64LE(pos);
            address = payload.subarray(pos + 8, pos + 24);
            pos += 24;
        }
        const port = payload.readUInt16BE(pos);
        pos += 2;
        // Retain only full/pruned block service with witness support, preserving advertised ports.
        if (!address.length || !(services & 1025n) || !(services & 8n)) continue;
        const peer = tryNormalizePublicEndpoint(formatIpAddress(address), port);
        if (!peer) continue;
        if (addressTimeMs === 0 || addressTimeMs > nowMs + 600_000) addressTimeMs = nowMs - 5 * DAY_MS;
        if (addressTimeMs < nowMs - 30 * DAY_MS) continue;
        const old = parsed.get(peer);
        if (!old || old.addressTimeMs < addressTimeMs) {
            parsed.set(peer, { peer, pingMs: null, addressTimeMs, sourcePriority: 1 });
        }
    }
    if (pos !== payload.length) throw new Error('Trailing bytes in discovery address message');
    return [...parsed.values()];
}

/** Bounded getaddr connections are independent of fast block delivery and Core RPC. */
export class P2pAddressDiscovery {
    private readonly cachePath: string;
    private readonly network: string;
    private readonly magic: number;
    private readonly candidates = new Map<string, AutoPeerCandidate>();
    private readonly nextFetch = new Map<string, number>();
    private dnsBootstrap: string[] = [];
    private nextDnsLookup = 0;
    private loaded = false;
    private gate: Promise<void> = Promise.resolve();

    constructor(
        dataDir: string,
        network: string,
        private readonly resolve: (host: string, signal: AbortSignal) => Promise<string[]> =
            async (host, signal) => (await withAbort(lookup(host, { all: true }), signal)).map(result => result.address),
    ) {
        this.cachePath = join(dataDir, 'p2p-fast-addresses.json');
        this.network = network.toLowerCase();
        if (!Object.hasOwn(NETWORK_MAGIC, this.network)) throw new Error('Unsupported discovery network');
        this.magic = NETWORK_MAGIC[this.network];
    }

    discover(
        bootstrap: string[], enableIpv6: boolean, isBlacklisted: (peer: string) => boolean, signal: AbortSignal,
    ): Promise<AutoPeerCandidate[]> {
        const work = this.gate.then(() => this.discoverCore(bootstrap, enableIpv6, isBlacklisted, signal));
        this.gate = work.then(() => undefined, () => undefined);
        return withAbort(work, signal);
    }

    private async discoverCore(
        bootstrap: string[], enableIpv6: boolean, isBlacklisted: (peer: string) => boolean, signal: AbortSignal,
    ): Promise<AutoPeerCandidate[]> {
        throwIfAborted(signal);
        await this.load(signal);
        const now = Date.now();
        for (const [peer, candidate] of this.candidates) {
            if (candidate.addressTimeMs < now - 30 * DAY_MS) this.candidates.delete(peer);
        }
        for (const [peer, next] of this.nextFetch) if (next < now - DAY_MS) this.nextFetch.delete(peer);
        const eligible = (peer: string) => !isBlacklisted(peer) && (enableIpv6 || !isIpv6PeerEndpoint(peer)) &&
            (this.nextFetch.get(peer.toLowerCase()) || 0) <= now;
        const uniqueBootstrap = new Map<string, string>();
        for (const peer of bootstrap) {
            if (!uniqueBootstrap.has(peer.toLowerCase())) uniqueBootstrap.set(peer.toLowerCase(), peer);
        }
        const known = [...uniqueBootstrap.values()].filter(eligible);
        const knownSet = new Set(known.map(peer => peer.toLowerCase()));
        const independent = shuffled([...this.candidates.keys()].filter(peer => !knownSet.has(peer.toLowerCase()) && eligible(peer)));
        // Half the queries rotate through learned addresses, without replacing persistent mining sockets.
        let sources = [...known.slice(0, 2), ...independent.slice(0, 2), ...known.slice(2)].slice(0, 4);
        const responded = await this.fetchSources(sources, now, signal);
        if (!responded && (this.network === 'mainnet' || this.network === 'bitcoin')) {
            await this.resolveBootstrap(now, signal);
            sources = shuffled(this.dnsBootstrap.filter(eligible)).slice(0, 4);
            await this.fetchSources(sources, now, signal);
        }
        const retained = [...this.candidates.values()].sort((a, b) => b.addressTimeMs - a.addressTimeMs).slice(0, MAX_CANDIDATES);
        this.candidates.clear();
        for (const candidate of retained) this.candidates.set(candidate.peer, candidate);
        await this.save(retained, signal);
        // IPv6 remains cached when disabled; selection and fetching independently enforce the setting.
        return retained.filter(candidate => !isBlacklisted(candidate.peer));
    }

    private async fetchSources(sources: string[], now: number, signal: AbortSignal): Promise<boolean> {
        let responded = false;
        for (let index = 0; index < sources.length; index += 2) {
            throwIfAborted(signal);
            const batch = sources.slice(index, index + 2);
            const results = await Promise.all(batch.map(source => this.fetch(source, signal)));
            results.forEach((result, offset) => {
                responded ||= result.length > 0;
                this.nextFetch.set(batch[offset].toLowerCase(), now + (result.length ? 30 : 5) * 60_000);
                for (const candidate of result) {
                    const old = this.candidates.get(candidate.peer);
                    if (!old || old.addressTimeMs < candidate.addressTimeMs) this.candidates.set(candidate.peer, candidate);
                }
            });
        }
        return responded;
    }

    private async resolveBootstrap(now: number, signal: AbortSignal): Promise<void> {
        if (now < this.nextDnsLookup) return;
        this.nextDnsLookup = now + 30 * 60_000;
        const results = await Promise.all(shuffled([...DNS_SEEDS]).slice(0, 3).map(async seed => {
            for (const host of [`x9.${seed}`, seed]) {
                throwIfAborted(signal);
                const timeout = new AbortController();
                const onAbort = () => timeout.abort(abortError(signal));
                signal.addEventListener('abort', onAbort, { once: true });
                const timer = setTimeout(() => timeout.abort(new Error('Discovery DNS lookup timed out')), 3000);
                try {
                    const addresses = await withAbort(this.resolve(host, timeout.signal), timeout.signal);
                    const peers = [...new Set(addresses.map(ip => tryNormalizePublicEndpoint(ip, 8333)).filter(Boolean))].slice(0, 32);
                    if (peers.length) return peers;
                } catch {
                    throwIfAborted(signal);
                } finally {
                    clearTimeout(timer);
                    signal.removeEventListener('abort', onAbort);
                }
            }
            return [] as string[];
        }));
        const resolved = [...new Set(results.flat())];
        if (resolved.length) this.dnsBootstrap = resolved;
    }

    private async fetch(source: string, signal: AbortSignal): Promise<AutoPeerCandidate[]> {
        throwIfAborted(signal);
        let endpoint: { host: string; port: number };
        try { endpoint = parseEndpoint(source, this.network, false); } catch { return []; }
        return new Promise<AutoPeerCandidate[]>((resolve, reject) => {
            const learned: AutoPeerCandidate[] = [];
            const socket = createConnection(endpoint);
            socket.setNoDelay(true);
            let settled = false;
            let gotVersion = false;
            let requested = false;
            let messageCount = 0;
            const header = Buffer.alloc(24);
            let headerOffset = 0;
            let command = '';
            let payloadLength = 0;
            let payloadOffset = 0;
            let payload: Buffer | null = null;
            let checksum: Buffer;
            const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
                socket.destroy();
                if (signal.aborted) reject(abortError(signal));
                else resolve(learned.slice(0, MAX_ADDRESSES));
            };
            const onAbort = () => finish();
            const timer = setTimeout(finish, 8000);
            signal.addEventListener('abort', onAbort, { once: true });
            const send = (name: string, value: Buffer = Buffer.alloc(0)) => {
                socket.write(createBitcoinP2pMessage(name, value, this.magic));
            };
            const processMessage = () => {
                if (payload) {
                    const hash = createHash('sha256').update(createHash('sha256').update(payload).digest()).digest();
                    if (!hash.subarray(0, 4).equals(checksum)) throw new Error('Discovery message checksum mismatch');
                }
                messageCount++;
                if (command === 'version' && !gotVersion) {
                    if (payload.length < 80) throw new Error('Truncated discovery version');
                    const protocol = payload.readInt32LE(0);
                    if (protocol < 70001) throw new Error('Unsupported discovery protocol version');
                    gotVersion = true;
                    if (protocol >= 70016) send('sendaddrv2');
                    send('verack');
                } else if (command === 'verack' && gotVersion && !requested) {
                    requested = true;
                    send('getaddr');
                } else if (command === 'ping') {
                    send('pong', payload);
                } else if ((command === 'addr' || command === 'addrv2') && requested) {
                    learned.push(...parseP2pAddresses(command, payload));
                    const { value: count } = readCompactSize(payload, 0);
                    // One address may be a self announcement preceding the getaddr response.
                    if (count !== 1n || learned.length >= MAX_ADDRESSES) finish();
                }
                if (messageCount >= 64) finish();
            };
            socket.on('connect', () => {
                if (settled) return;
                try {
                    const version = buildVersionPayload(0, { host: socket.remoteAddress, port: socket.remotePort });
                    version.writeBigUInt64LE(0n, 4); // Discovery sockets do not offer full blocks or transactions.
                    send('version', version);
                } catch { finish(); }
            });
            socket.on('error', finish);
            socket.on('close', finish);
            socket.on('data', (chunk: Buffer) => {
                try {
                    let offset = 0;
                    while (offset < chunk.length && !settled) {
                        if (headerOffset < 24) {
                            const count = Math.min(24 - headerOffset, chunk.length - offset);
                            chunk.copy(header, headerOffset, offset, offset + count);
                            headerOffset += count;
                            offset += count;
                            if (headerOffset < 24) continue;
                            if (header.readUInt32LE(0) !== this.magic) throw new Error('Discovery peer network magic mismatch');
                            const commandBytes = header.subarray(4, 16);
                            const zero = commandBytes.indexOf(0);
                            if (zero >= 0 && commandBytes.subarray(zero).some(byte => byte !== 0)) throw new Error('Invalid command padding');
                            const name = commandBytes.subarray(0, zero < 0 ? 12 : zero);
                            if (!name.length || name.some(byte => byte < 0x20 || byte > 0x7e)) throw new Error('Invalid discovery command');
                            command = name.toString('ascii');
                            payloadLength = header.readUInt32LE(16);
                            if (payloadLength > 4 * 1024 * 1024 ||
                                ((command === 'addr' || command === 'addrv2') && payloadLength > 600 * 1024) ||
                                (command === 'version' && payloadLength > 1024) ||
                                (command === 'verack' && payloadLength !== 0) || (command === 'ping' && payloadLength !== 8)) {
                                throw new Error('Oversized discovery message');
                            }
                            checksum = Buffer.from(header.subarray(20, 24));
                            payload = ['version', 'verack', 'addr', 'addrv2', 'ping'].includes(command) ? Buffer.alloc(payloadLength) : null;
                            payloadOffset = 0;
                        }
                        const count = Math.min(payloadLength - payloadOffset, chunk.length - offset);
                        if (payload) chunk.copy(payload, payloadOffset, offset, offset + count);
                        payloadOffset += count;
                        offset += count;
                        if (payloadOffset === payloadLength) {
                            processMessage();
                            headerOffset = 0;
                        }
                    }
                } catch { finish(); }
            });
            if (signal.aborted) finish();
        });
    }

    private async load(signal: AbortSignal): Promise<void> {
        if (this.loaded) return;
        this.loaded = true;
        try {
            if ((await stat(this.cachePath)).size > 2 * 1024 * 1024) throw new Error('Discovery cache exceeds size limit');
            const cached: unknown = JSON.parse(await readFile(this.cachePath, { encoding: 'utf8', signal }));
            if (!Array.isArray(cached)) throw new Error('Invalid discovery cache');
            const now = Date.now();
            for (const entry of cached.slice(0, MAX_CANDIDATES)) {
                if (!entry || typeof entry !== 'object') continue;
                // Read peer cache records with supported property casing.
                const peer = tryNormalizePublicEndpoint(entry.peer ?? entry.Peer);
                const addressTimeMs = entry.addressTimeMs ?? entry.AddressTimeMs;
                if (peer && Number.isSafeInteger(addressTimeMs) && addressTimeMs >= now - 30 * DAY_MS && addressTimeMs <= now + 600_000) {
                    this.candidates.set(peer, { peer, pingMs: null, addressTimeMs, sourcePriority: 1 });
                }
            }
        } catch (error) {
            throwIfAborted(signal);
            if (error.code !== 'ENOENT') console.warn(`Bitcoin P2P discovery cache ignored: ${error.message}`);
        }
    }

    private async save(candidates: AutoPeerCandidate[], signal: AbortSignal): Promise<void> {
        throwIfAborted(signal);
        await mkdir(dirname(this.cachePath), { recursive: true });
        const temporary = `${this.cachePath}.tmp`;
        try {
            await writeFile(temporary, JSON.stringify(candidates), { encoding: 'utf8', signal });
            throwIfAborted(signal);
            await rename(temporary, this.cachePath);
        } finally {
            await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
        }
    }
}
