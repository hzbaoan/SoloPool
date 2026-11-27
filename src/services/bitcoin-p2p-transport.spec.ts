import { ConfigService } from '@nestjs/config';
import { type AddressInfo, createServer, type Server, type Socket } from 'node:net';
import { Subject } from 'rxjs';
import { StratumV1JobsService } from './stratum-v1-jobs.service';
import {
    BitcoinP2pFastService, BitcoinP2pStreamDecoder, buildVersionPayload,
    createBitcoinP2pMessage, parseBitcoinP2pHeader,
} from './bitcoin-p2p-fast.service';

const MAGIC = 0xdab5bffa;
const GENESIS = Buffer.from('01000000' + '00'.repeat(32) +
    '3ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a' +
    '29ab5f49ffff001d1dac2b7c', 'hex');
const waitFor = async (condition: () => boolean) => {
    for (let attempt = 0; attempt < 400; attempt++) {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error('P2P test condition timed out');
};

describe('streamed P2P block notifications', () => {
    it.each(['block', 'cmpctblock'])('publishes an 80-byte %s header without checking its checksum, drains the body and reads the next frame', command => {
        const early = jest.fn();
        const message = jest.fn();
        const decoder = new BitcoinP2pStreamDecoder(MAGIC, message, early);
        const frame = createBitcoinP2pMessage(command, Buffer.concat([GENESIS, Buffer.alloc(100000)]), MAGIC);
        frame[20] ^= 1;
        frame[frame.length - 1] ^= 1;
        const next = createBitcoinP2pMessage('verack', Buffer.alloc(0), MAGIC);
        const hashes = jest.spyOn(require('node:crypto'), 'createHash');
        try {
            decoder.push(frame.subarray(0, 13));
            decoder.push(frame.subarray(13, 104));
            expect(early).toHaveBeenCalledWith(command, GENESIS);
            expect(message).not.toHaveBeenCalled();
            decoder.push(Buffer.concat([frame.subarray(104), next]));
            expect(message.mock.calls).toEqual([[command, GENESIS], ['verack', Buffer.alloc(0)]]);
            expect(early).toHaveBeenCalledTimes(1);
            expect(hashes).not.toHaveBeenCalled();
        } finally { hashes.mockRestore(); }
    });

    it('rejects invalid streamed magic, command formatting and payload bounds', () => {
        const frame = createBitcoinP2pMessage('block', GENESIS, MAGIC);
        frame[0] ^= 1;
        expect(() => new BitcoinP2pStreamDecoder(MAGIC, jest.fn(), jest.fn()).push(frame)).toThrow('network magic');
        const invalidCommand = createBitcoinP2pMessage('block', GENESIS, MAGIC);
        invalidCommand[4] = 0x1f;
        expect(() => new BitcoinP2pStreamDecoder(MAGIC, jest.fn(), jest.fn()).push(invalidCommand)).toThrow('command');
        const invalidPadding = createBitcoinP2pMessage('block', GENESIS, MAGIC);
        invalidPadding[15] = 1;
        expect(() => new BitcoinP2pStreamDecoder(MAGIC, jest.fn(), jest.fn()).push(invalidPadding)).toThrow('command padding');
        const oversized = Buffer.alloc(24);
        oversized.writeUInt32LE(MAGIC);
        oversized.write('block', 4);
        oversized.writeUInt32LE(4 * 1024 * 1024 + 1, 16);
        expect(() => new BitcoinP2pStreamDecoder(MAGIC, jest.fn(), jest.fn()).push(oversized)).toThrow('too large');
    });
});

describe('P2P session and authoritative tip announcements', () => {
    let server: Server;
    let socket: Socket;
    let service: BitcoinP2pFastService;
    let lifetime: AbortController;
    let task: Promise<void>;
    let messages: Array<{ command: string; payload: Buffer }>;
    let rpc: { getBlockHeader: jest.Mock };
    let events: any[];

    beforeEach(async () => {
        messages = [];
        events = [];
        rpc = { getBlockHeader: jest.fn().mockResolvedValue(GENESIS.toString('hex')) };
        service = new BitcoinP2pFastService(new ConfigService({ NETWORK: 'regtest' }), rpc as any);
        service.events$.subscribe(event => events.push(event));
        server = createServer(connection => {
            socket = connection;
            const decoder = new BitcoinP2pStreamDecoder(MAGIC, (command, payload) => messages.push({ command, payload }), () => {});
            connection.on('data', chunk => decoder.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        lifetime = new AbortController();
        task = service.runPeer(`127.0.0.1:${(server.address() as AddressInfo).port}`, lifetime.signal);
        await waitFor(() => messages.some(message => message.command === 'version'));
    });

    afterEach(async () => {
        lifetime.abort();
        service.onModuleDestroy();
        socket?.destroy();
        await task;
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    const send = (socket: Socket, command: string, payload: Buffer = Buffer.alloc(0)) =>
        socket.write(createBitcoinP2pMessage(command, payload, MAGIC));

    it('completes version/verack, sends Core tip, and answers getheaders using one cached RPC', async () => {
        const tip = parseBitcoinP2pHeader(GENESIS).blockHash;
        service.setLocalTip(tip, 100);
        service.setAuthoritativeTip(tip, 100);
        send(socket, 'version', buildVersionPayload(100));
        await waitFor(() => messages.some(message => message.command === 'verack'));
        expect(messages.some(message => message.command === 'sendcmpct')).toBe(false);
        send(socket, 'verack');
        await waitFor(() => messages.some(message => message.command === 'headers'));
        expect(events.some(event => event.state === 'connected')).toBe(true);
        expect(events.some(event => event.tcpConnected && event.latencyMs >= 0)).toBe(true);
        expect(messages.find(message => message.command === 'sendcmpct').payload.readBigUInt64LE(1)).toBe(2n);
        expect(messages.find(message => message.command === 'headers').payload).toEqual(Buffer.concat([Buffer.from([1]), GENESIS, Buffer.from([0])]));
        const request = Buffer.alloc(69);
        request.writeInt32LE(70016);
        request[4] = 1;
        send(socket, 'getheaders', request);
        await waitFor(() => messages.filter(message => message.command === 'headers').length === 2);
        expect(rpc.getBlockHeader).toHaveBeenCalledTimes(1);
        const nonce = Buffer.alloc(8, 7);
        send(socket, 'ping', nonce);
        await waitFor(() => messages.some(message => message.command === 'pong'));
        expect(messages.find(message => message.command === 'pong').payload).toEqual(nonce);
    });

    it('becomes ready on the first verack even when version arrives later', async () => {
        send(socket, 'verack');
        await waitFor(() => events.some(event => event.state === 'connected'));
        await waitFor(() => messages.some(message => message.command === 'sendheaders'));
        expect(messages.filter(message => message.command === 'sendcmpct')).toHaveLength(1);
        expect(messages.filter(message => message.command === 'sendheaders')).toHaveLength(1);
        send(socket, 'verack');
        send(socket, 'version', buildVersionPayload(0));
        send(socket, 'version', buildVersionPayload(0));
        const nonce = Buffer.alloc(8, 3);
        send(socket, 'ping', nonce);
        await waitFor(() => messages.some(message => message.command === 'pong'));
        expect(messages.filter(message => message.command === 'verack')).toHaveLength(1);
        expect(messages.filter(message => message.command === 'sendcmpct')).toHaveLength(1);
        expect(events.filter(event => event.state === 'connected')).toHaveLength(1);
        expect(messages.find(message => message.command === 'pong').payload).toEqual(nonce);
    });

    it('announces a valid block header while its body is still pending and throttles duplicate inventory', async () => {
        send(socket, 'version', buildVersionPayload(0));
        send(socket, 'verack');
        await waitFor(() => events.some(event => event.state === 'connected'));
        service.setLocalTip('11'.repeat(32), 0);
        const inventory = Buffer.alloc(37);
        inventory[0] = 1;
        inventory.writeUInt32LE(2, 1);
        send(socket, 'inv', inventory);
        send(socket, 'inv', inventory);
        await waitFor(() => messages.some(message => message.command === 'getheaders'));
        const received: any[] = [];
        service.announcements$.subscribe(header => received.push(header));
        const frame = createBitcoinP2pMessage('block', Buffer.concat([GENESIS, Buffer.alloc(1000)]), MAGIC);
        socket.write(frame.subarray(0, 104));
        await waitFor(() => received.length === 1);
        expect(received[0].blockHash).toBe(parseBitcoinP2pHeader(GENESIS).blockHash);
        expect(messages.filter(message => message.command === 'getheaders')).toHaveLength(1);
        socket.write(frame.subarray(104));
    });

    it('probes TCP independently and stops cleanly during an incomplete handshake', async () => {
        const peer = `127.0.0.1:${(server.address() as AddressInfo).port}`;
        expect(await service.probePeer(peer, lifetime.signal)).toBeGreaterThanOrEqual(0);
        lifetime.abort();
        await task;
        expect(events.some(event => event.state === 'connected')).toBe(false);
    });

    it('hashes an incoming headers entry once and accepts an incorrect payload checksum', async () => {
        send(socket, 'verack');
        await waitFor(() => events.some(event => event.state === 'connected'));
        await waitFor(() => messages.some(message => message.command === 'sendheaders'));
        const received: any[] = [];
        service.announcements$.subscribe(header => received.push(header));
        const frame = createBitcoinP2pMessage('headers', Buffer.concat([Buffer.from([1]), GENESIS, Buffer.from([0])]), MAGIC);
        frame[20] ^= 1;
        const hashes = jest.spyOn(require('node:crypto'), 'createHash');
        try {
            socket.write(frame);
            await waitFor(() => received.length === 1);
            // Only the block header is hashed; the incoming frame is not.
            expect(hashes).toHaveBeenCalledTimes(2);
        } finally { hashes.mockRestore(); }
        expect(received[0].header).toEqual(GENESIS);
        expect(received[0].signal.aborted).toBe(false);
        expect(events.filter(event => event.state === 'failed')).toHaveLength(0);
    });

    it.each(['block', 'cmpctblock'])('keeps an early %s announcement valid while draining a body with an incorrect checksum', async command => {
        send(socket, 'verack');
        await waitFor(() => events.some(event => event.state === 'connected'));
        const received: any[] = [];
        service.announcements$.subscribe(header => received.push(header));
        const frame = createBitcoinP2pMessage(command, Buffer.concat([GENESIS, Buffer.alloc(1000)]), MAGIC);
        frame[20] ^= 1;
        frame[frame.length - 1] ^= 1;
        socket.write(frame.subarray(0, 104));
        await waitFor(() => received.length === 1);
        expect(received[0].signal.aborted).toBe(false);
        socket.write(Buffer.concat([frame.subarray(104), createBitcoinP2pMessage('ping', Buffer.alloc(8, 5), MAGIC)]));
        await waitFor(() => messages.some(message => message.command === 'pong'));
        expect(received[0].signal.aborted).toBe(false);
        expect(received).toHaveLength(1);
        expect(events.filter(event => event.state === 'failed')).toHaveLength(0);
    });

    it.each(['block', 'cmpctblock'])('invalidates an early %s announcement when the peer closes before the declared body ends', async command => {
        send(socket, 'verack');
        await waitFor(() => events.some(event => event.state === 'connected'));
        const received: any[] = [];
        service.announcements$.subscribe(header => received.push(header));
        const frame = createBitcoinP2pMessage(command, Buffer.concat([GENESIS, Buffer.alloc(1000)]), MAGIC);
        const warning = jest.spyOn(console, 'warn').mockImplementation();
        try {
            socket.write(frame.subarray(0, 104));
            await waitFor(() => received.length === 1);
            expect(received[0].signal.aborted).toBe(false);
            socket.end(frame.subarray(104, 114));
            await waitFor(() => events.some(event => event.state === 'failed'));
            expect(received[0].signal.aborted).toBe(true);
            expect(received).toHaveLength(1);
            expect(events.find(event => event.state === 'failed').error).toContain('stream closed');
        } finally { warning.mockRestore(); }
    });

    it('ignores malformed inventory, short blocks, invalid work and extension commands without losing the peer', async () => {
        send(socket, 'version', buildVersionPayload(0));
        send(socket, 'verack');
        await waitFor(() => events.some(event => event.state === 'connected'));
        service.setLocalTip('11'.repeat(32), 0);
        const received = jest.fn();
        service.announcements$.subscribe(received);
        send(socket, 'inv', Buffer.from([1]));
        send(socket, 'block', Buffer.alloc(79));
        send(socket, 'x_extension', Buffer.alloc(100));
        const badWork = Buffer.from(GENESIS);
        badWork.writeUInt32LE(0, 72);
        send(socket, 'cmpctblock', badWork);
        send(socket, 'ping', Buffer.alloc(8, 9));
        await waitFor(() => messages.some(message => message.command === 'pong'));
        expect(received).not.toHaveBeenCalled();
        expect(events.filter(event => event.state === 'failed')).toHaveLength(0);
    });

    it('shares a slow tip RPC across peers and preserves getheaders received while it is in flight', async () => {
        let release: (value: string) => void;
        rpc.getBlockHeader.mockImplementation(() => new Promise<string>(resolve => { release = resolve; }));
        service.setAuthoritativeTip(parseBitcoinP2pHeader(GENESIS).blockHash, 0);
        const firstSocket = socket;
        const otherLifetime = new AbortController();
        const otherTask = service.runPeer(`127.0.0.1:${(server.address() as AddressInfo).port}`, otherLifetime.signal);
        try {
            await waitFor(() => messages.filter(message => message.command === 'version').length === 2);
            const secondSocket = socket;
            for (const connection of [firstSocket, secondSocket]) {
                send(connection, 'version', buildVersionPayload(0));
                send(connection, 'verack');
            }
            await waitFor(() => events.filter(event => event.state === 'connected').length === 2);
            expect(rpc.getBlockHeader).toHaveBeenCalledTimes(1);
            const request = Buffer.alloc(69);
            request.writeUInt32LE(70016);
            request[4] = 1;
            send(firstSocket, 'getheaders', request);
            for (const connection of [firstSocket, secondSocket]) send(connection, 'ping', Buffer.alloc(8, 7));
            await waitFor(() => messages.filter(message => message.command === 'pong').length === 2);
            expect(messages.filter(message => message.command === 'headers')).toHaveLength(0);
            release(GENESIS.toString('hex'));
            await waitFor(() => messages.filter(message => message.command === 'headers').length === 3);
            expect(rpc.getBlockHeader).toHaveBeenCalledTimes(1);
        } finally {
            release?.(GENESIS.toString('hex'));
            otherLifetime.abort();
            await otherTask;
        }
    });
});

describe('P2P frames connected to fast mining jobs', () => {
    it.each(['headers', 'cmpctblock', 'block'])('processes two linked %s frames in one TCP chunk before Core catches up', async command => {
        const magic = 0xd9b4bef9;
        const first = Buffer.from('010000006fe28c0ab6f1b372c1a6a246ae63f74f931e8365e15a089c68d6190000000000' +
            '982051fd1e4ba744bbbe680e1fee14677ba1a3c3540bf7b1cdb606e857233e0e61bc6649ffff001d01e36299', 'hex');
        const second = Buffer.from('010000004860eb18bf1b1620e37e9490fc8a427514416fd75159ab86688e9a8300000000' +
            'd5fdcc541e25de1c7a5addedf24858b8bb665c9f36ef744ee42c316022c90f9bb0bc6649ffff001d08d2bd61', 'hex');
        const templates = new Subject<any>();
        const config = new ConfigService({ NETWORK: 'mainnet' });
        const rpc = { blockTemplate$: templates.asObservable(), getBlockHeader: jest.fn().mockResolvedValue(GENESIS.toString('hex')),
            refreshBlockTemplate: jest.fn().mockRejectedValue(new Error('Core is behind')) };
        const service = new BitcoinP2pFastService(config, rpc as any);
        const jobs = new StratumV1JobsService(rpc as any, service, config);
        const published: any[] = [];
        jobs.newMiningJob$.subscribe(job => published.push(job));
        const lifetime = new AbortController();
        let connection: Socket;
        let task: Promise<void>;
        let ready = false;
        service.events$.subscribe(event => { if (event.state === 'connected') ready = true; });
        const server = createServer(socket => {
            connection = socket;
            const decoder = new BitcoinP2pStreamDecoder(magic, received => {
                if (received === 'version') socket.write(Buffer.concat([
                    createBitcoinP2pMessage('version', buildVersionPayload(0), magic),
                    createBitcoinP2pMessage('verack', Buffer.alloc(0), magic),
                ]));
            }, () => {});
            socket.on('data', chunk => decoder.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        });
        try {
            templates.next({ version: 0x20000000, height: 1, previousblockhash: parseBitcoinP2pHeader(GENESIS).blockHash,
                bits: '1d00ffff', target: (0xffffn << 208n).toString(16).padStart(64, '0'),
                curtime: first.readUInt32LE(68), mintime: first.readUInt32LE(68), transactions: [], coinbasevalue: 5000000000 });
            await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
            task = service.runPeer(`127.0.0.1:${(server.address() as AddressInfo).port}`, lifetime.signal);
            await waitFor(() => ready);
            const payload = (header: Buffer) => command === 'headers'
                ? Buffer.concat([Buffer.from([1]), header, Buffer.from([0])]) : header;
            connection.write(Buffer.concat([createBitcoinP2pMessage(command, payload(first), magic),
                createBitcoinP2pMessage(command, payload(second), magic)]));
            await waitFor(() => published.length === 3);
            expect(published.map(job => job.blockData.height)).toEqual([1, 2, 3]);
            expect(published[2].block.prevHash).toEqual(Buffer.from(parseBitcoinP2pHeader(second).blockHash, 'hex').reverse());
            expect(rpc.refreshBlockTemplate).not.toHaveBeenCalled();
        } finally {
            jobs.onModuleDestroy();
            lifetime.abort();
            service.onModuleDestroy();
            connection?.destroy();
            await task;
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });
});
