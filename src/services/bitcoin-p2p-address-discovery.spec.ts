import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { P2pAddressDiscovery, parseP2pAddresses } from './bitcoin-p2p-address-discovery';
import { ipAddressBytes } from './bitcoin-p2p-endpoint';
import { buildVersionPayload, createBitcoinP2pMessage, parseBitcoinP2pFrame } from './bitcoin-p2p-fast.service';

const MAGIC = 0xdab5bffa;
const now = Math.floor(Date.now() / 1000);

function compact(value: number): Buffer {
    if (value < 253) return Buffer.from([value]);
    const result = Buffer.alloc(3);
    result[0] = 253;
    result.writeUInt16LE(value, 1);
    return result;
}

type Entry = [host: string, port: number, services?: number, time?: number];
function addresses(v2: boolean, entries: Entry[]): Buffer {
    const result = [compact(entries.length)];
    for (const [host, port, services = 9, time = now] of entries) {
        const timestamp = Buffer.alloc(4);
        timestamp.writeUInt32LE(time);
        const bytes = ipAddressBytes(host);
        const encodedPort = Buffer.alloc(2);
        encodedPort.writeUInt16BE(port);
        result.push(timestamp);
        if (v2) result.push(compact(services), Buffer.from([bytes.length === 4 ? 1 : 2]), compact(bytes.length), bytes);
        else {
            const serviceBytes = Buffer.alloc(8);
            serviceBytes.writeBigUInt64LE(BigInt(services));
            const mapped = bytes.length === 4 ? Buffer.concat([Buffer.alloc(10), Buffer.from([255, 255]), bytes]) : bytes;
            result.push(serviceBytes, mapped);
        }
        result.push(encodedPort);
    }
    return Buffer.concat(result);
}

describe('Bitcoin P2P address discovery', () => {
    let dataDir: string;
    const sockets = new Set<Socket>();
    let server: ReturnType<typeof createServer>;
    beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'solo-p2p-discovery-')); });
    afterEach(async () => {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        if (server?.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        await rm(dataDir, { recursive: true, force: true });
    });

    it.each([false, true])('filters, deduplicates and fully validates addr v2=%s', v2 => {
        const command = v2 ? 'addrv2' : 'addr';
        const payload = addresses(v2, [
            ['8.8.8.8', 8333], ['8.8.8.8', 8333, 9, now - 60], ['2001:4860:4860::8888', 9333, 1032],
            ['127.0.0.1', 8333], ['10.1.2.3', 8333], ['9.9.9.9', 8333, 1], ['1.1.1.1', 0],
        ]);
        expect(parseP2pAddresses(command, payload, now * 1000)).toEqual([
            { peer: '8.8.8.8:8333', pingMs: null, addressTimeMs: now * 1000, sourcePriority: 1 },
            { peer: '[2001:4860:4860::8888]:9333', pingMs: null, addressTimeMs: now * 1000, sourcePriority: 1 },
        ]);
        for (let length = 0; length < payload.length; length++) {
            expect(() => parseP2pAddresses(command, payload.subarray(0, length))).toThrow();
        }
        expect(() => parseP2pAddresses(command, Buffer.concat([payload, Buffer.from([0])]))).toThrow('Trailing');
        expect(() => parseP2pAddresses(command, Buffer.from([253, 233, 3]))).toThrow('Too many');
        expect(() => parseP2pAddresses(command, Buffer.from([253, 1, 0]))).toThrow('Noncanonical');
    });

    it('skips unknown networks and mapped addrv2 entries without losing framing, and normalizes future timestamps', () => {
        const known = addresses(true, [['8.8.4.4', 8333]]);
        const timestamp = Buffer.alloc(4);
        timestamp.writeUInt32LE(now);
        const unknown = Buffer.concat([Buffer.from([2]), timestamp, Buffer.from([9, 99, 3, 1, 2, 3, 0x20, 0x8d]), known.subarray(1)]);
        expect(parseP2pAddresses('addrv2', unknown, now * 1000).map(item => item.peer)).toEqual(['8.8.4.4:8333']);
        const wrongLength = Buffer.from(known);
        wrongLength[7] = 16;
        expect(() => parseP2pAddresses('addrv2', wrongLength)).toThrow();
        expect(parseP2pAddresses('addrv2', addresses(true, [['::ffff:8.8.8.8', 8333]]))).toEqual([]);
        expect(parseP2pAddresses('addrv2', addresses(true, [['8.8.4.4', 8333, 9, now + 3600]]), now * 1000)[0].addressTimeMs)
            .toBe((now - 5 * 86400) * 1000);
        expect(parseP2pAddresses('addrv2', addresses(true, [['8.8.4.4', 8333, 9, now - 31 * 86400]]), now * 1000)).toEqual([]);
    });

    it.each(['addr', 'v2', 'v2-addr-response', 'bad-checksum', 'wrong-network'])
    ('negotiates independent discovery, serves ping and rejects invalid frames: %s', async scenario => {
        const commands: string[] = [];
        let serverError: Error;
        server = createServer(socket => {
            sockets.add(socket);
            socket.on('error', error => { serverError = error; });
            socket.once('close', () => sockets.delete(socket));
            let input = Buffer.alloc(0);
            socket.on('data', chunk => {
                try {
                    input = Buffer.concat([input, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
                    while (input.length >= 24) {
                        const length = input.readUInt32LE(16) + 24;
                        if (input.length < length) break;
                        const { command, payload } = parseBitcoinP2pFrame(input.subarray(0, length), MAGIC);
                        input = input.subarray(length);
                        commands.push(command);
                        if (command === 'version') {
                            expect(payload.readBigUInt64LE(4)).toBe(0n);
                            const version = buildVersionPayload(100);
                            version.writeInt32LE(scenario === 'addr' ? 70015 : 70016);
                            socket.write(createBitcoinP2pMessage('version', version, MAGIC));
                        } else if (command === 'verack') socket.write(createBitcoinP2pMessage('verack', Buffer.alloc(0), MAGIC));
                        else if (command === 'getaddr') socket.write(createBitcoinP2pMessage('ping', Buffer.from('12345678'), MAGIC));
                        else if (command === 'pong') {
                            expect(payload.toString()).toBe('12345678');
                            const v2 = scenario !== 'addr' && scenario !== 'v2-addr-response';
                            const name = v2 ? 'addrv2' : 'addr';
                            const frame = createBitcoinP2pMessage(name, addresses(v2, [['8.8.8.8', 8333], ['2001:4860:4860::8888', 9333, 1032]]), MAGIC);
                            if (scenario === 'bad-checksum') frame[20] ^= 1;
                            if (scenario === 'wrong-network') frame.writeUInt32LE(0xd9b4bef9, 0);
                            if (!scenario.startsWith('bad') && scenario !== 'wrong-network') {
                                // Unknown messages are drained without retaining their payload.
                                socket.write(createBitcoinP2pMessage('tx', Buffer.alloc(128 * 1024), MAGIC));
                                socket.write(createBitcoinP2pMessage(name, addresses(v2, [['8.8.8.8', 8333]]), MAGIC));
                                // Extension commands are printable ASCII, and may contain punctuation.
                                const extension = createBitcoinP2pMessage('tx', Buffer.alloc(128 * 1024), MAGIC);
                                extension.fill(0, 4, 16);
                                extension.write('peer_ext', 4, 'ascii');
                                socket.write(extension);
                            }
                            socket.end(frame);
                        }
                    }
                } catch (error) { serverError = error; socket.destroy(); }
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address() as AddressInfo;
        const discovery = new P2pAddressDiscovery(dataDir, 'regtest');
        const candidates = await discovery.discover([`127.0.0.1:${port}`], false, () => false, new AbortController().signal);
        expect(serverError).toBeUndefined();
        expect(commands).toEqual(scenario === 'addr' ? ['version', 'verack', 'getaddr', 'pong'] : ['version', 'sendaddrv2', 'verack', 'getaddr', 'pong']);
        if (scenario === 'bad-checksum' || scenario === 'wrong-network') expect(candidates).toEqual([]);
        else {
            // A one-address self announcement is followed by the complete getaddr response.
            expect(new Set(candidates.map(item => item.peer))).toEqual(new Set(['8.8.8.8:8333', '[2001:4860:4860::8888]:9333']));
            expect(JSON.parse(await readFile(join(dataDir, 'p2p-fast-addresses.json'), 'utf8'))).toHaveLength(2);
            const restored = new P2pAddressDiscovery(dataDir, 'regtest');
            expect(await restored.discover([], false, () => true, new AbortController().signal)).toEqual([]);
            expect(JSON.parse(await readFile(join(dataDir, 'p2p-fast-addresses.json'), 'utf8'))).toHaveLength(2);
        }
    });

    it('bounds DNS seed fallback and caches its cooldown without contacting nonpublic results', async () => {
        const resolve = jest.fn(async () => ['127.0.0.1', '10.0.0.1']);
        const discovery = new P2pAddressDiscovery(dataDir, 'mainnet', resolve);
        const signal = new AbortController().signal;
        expect(await discovery.discover([], false, () => false, signal)).toEqual([]);
        expect(resolve).toHaveBeenCalledTimes(6);
        expect(await discovery.discover([], false, () => false, signal)).toEqual([]);
        expect(resolve).toHaveBeenCalledTimes(6);
        const abort = new AbortController();
        abort.abort();
        await expect(discovery.discover([], false, () => false, abort.signal)).rejects.toThrow();
    });

    it.each(['checksum', 'address-tail', 'eof'])('retains earlier complete address messages when a later response fails: %s', async failure => {
        server = createServer(socket => {
            sockets.add(socket);
            socket.on('error', () => undefined);
            socket.once('close', () => sockets.delete(socket));
            let input = Buffer.alloc(0);
            socket.on('data', chunk => {
                input = Buffer.concat([input, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
                while (input.length >= 24) {
                    const length = 24 + input.readUInt32LE(16);
                    if (input.length < length) break;
                    const { command } = parseBitcoinP2pFrame(input.subarray(0, length), MAGIC);
                    input = input.subarray(length);
                    if (command === 'version') socket.write(Buffer.concat([
                        createBitcoinP2pMessage('version', buildVersionPayload(0), MAGIC),
                        createBitcoinP2pMessage('verack', Buffer.alloc(0), MAGIC),
                    ]));
                    if (command === 'getaddr') {
                        const first = createBitcoinP2pMessage('addr', addresses(false, [['8.8.8.8', 8333]]), MAGIC);
                        let second = createBitcoinP2pMessage('addr', addresses(false, [['9.9.9.9', 8333]]), MAGIC);
                        if (failure === 'checksum') second[20] ^= 1;
                        if (failure === 'address-tail') second = createBitcoinP2pMessage('addr', Buffer.from([1, 0]), MAGIC);
                        if (failure === 'eof') second = second.subarray(0, 30);
                        socket.end(Buffer.concat([first, second]));
                    }
                }
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const peer = `127.0.0.1:${(server.address() as AddressInfo).port}`;
        const discovery = new P2pAddressDiscovery(dataDir, 'regtest');
        expect((await discovery.discover([peer], false, () => false, new AbortController().signal)).map(item => item.peer))
            .toEqual(['8.8.8.8:8333']);
    });

    it('keeps the first bootstrap spelling when duplicate names differ only by case', async () => {
        const discovery = new P2pAddressDiscovery(dataDir, 'regtest');
        const fetch = jest.spyOn(discovery as any, 'fetch').mockResolvedValue([]);
        await discovery.discover(['NODE.example:8333', 'node.EXAMPLE:8333'], false, () => false, new AbortController().signal);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.mock.calls[0][0]).toBe('NODE.example:8333');
    });

    it('cancels an active discovery socket without waiting for its eight-second deadline', async () => {
        let accepted: () => void;
        const connected = new Promise<void>(resolve => { accepted = resolve; });
        server = createServer(socket => {
            sockets.add(socket);
            socket.on('error', () => undefined);
            socket.once('close', () => sockets.delete(socket));
            socket.once('data', accepted);
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address() as AddressInfo;
        const controller = new AbortController();
        const discovery = new P2pAddressDiscovery(dataDir, 'regtest');
        const pending = discovery.discover([`127.0.0.1:${port}`], false, () => false, controller.signal);
        await connected;
        controller.abort(new Error('Stopped by test'));
        await expect(pending).rejects.toThrow('Stopped by test');
    });

    it('cancels a DNS resolver that does not support cancellation', async () => {
        let started: () => void;
        const resolving = new Promise<void>(resolve => { started = resolve; });
        const discovery = new P2pAddressDiscovery(dataDir, 'mainnet', () => {
            started();
            return new Promise<string[]>(() => undefined);
        });
        const controller = new AbortController();
        const pending = discovery.discover([], false, () => false, controller.signal);
        await resolving;
        controller.abort(new Error('DNS cancelled'));
        await expect(pending).rejects.toThrow('DNS cancelled');
    });

    it('loads peer cache fields while ignoring invalid records individually', async () => {
        await writeFile(join(dataDir, 'p2p-fast-addresses.json'), JSON.stringify([
            { Peer: '8.8.8.8:8333', PingMs: 99, AddressTimeMs: now * 1000, SourcePriority: 9 },
            null, { Peer: '10.1.1.1:8333', AddressTimeMs: now * 1000 }, { Peer: '9.9.9.9:8333', AddressTimeMs: 'broken' },
        ]));
        const discovery = new P2pAddressDiscovery(dataDir, 'regtest');
        // Keep restored candidates out of source fetching by temporarily blacklisting them.
        await discovery.discover([], false, () => true, new AbortController().signal);
        expect(JSON.parse(await readFile(join(dataDir, 'p2p-fast-addresses.json'), 'utf8'))).toEqual([
            { peer: '8.8.8.8:8333', pingMs: null, addressTimeMs: now * 1000, sourcePriority: 1 },
        ]);
    });
});
