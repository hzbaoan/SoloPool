import type { ConfigService } from '@nestjs/config';
import { EventEmitter } from 'node:events';
import net = require('node:net');
import { configurePoolLogging, flushPoolLogs } from '../utils/pool-logger';
import { capturePoolLogWrites } from '../../test/helpers/logging';
import {
    BitcoinP2pFastService, type BitcoinP2pPeerEvent, buildVersionPayload,
    createBitcoinP2pMessage, parseBitcoinP2pFrame,
} from './bitcoin-p2p-fast.service';

const MAGIC = 0xdab5bffa;
const PEER = '127.0.0.1:18444';
const flushMessages = () => jest.advanceTimersByTimeAsync(0);

class TestSocket extends EventEmitter {
    readonly frames: Buffer[] = [];
    readonly remoteAddress = '127.0.0.1';
    readonly remotePort = 18444;
    destroyed = false;
    private paused = false;
    private readonly inbound: Buffer[] = [];
    private readonly heldCommands = new Set<string>();
    private readonly pendingWrites: Array<{ command: string; callback: (error?: Error) => void }> = [];

    setNoDelay(): this { return this; }

    pause(): this { this.paused = true; return this; }

    resume(): this {
        this.paused = false;
        while (!this.paused && !this.destroyed && this.inbound.length) this.emit('data', this.inbound.shift());
        return this;
    }

    write(frame: Buffer, callback: (error?: Error) => void): boolean {
        this.frames.push(Buffer.from(frame));
        const command = parseBitcoinP2pFrame(frame, MAGIC).command;
        if (this.heldCommands.has(command)) this.pendingWrites.push({ command, callback });
        else callback();
        return true;
    }

    holdWrites(command: string): void { this.heldCommands.add(command); }

    releaseWrite(command: string, error?: Error): void {
        const index = this.pendingWrites.findIndex(write => write.command === command);
        if (index < 0) throw new Error(`No pending ${command} write`);
        this.pendingWrites.splice(index, 1)[0].callback(error);
    }

    destroy(): this {
        if (!this.destroyed) {
            this.destroyed = true;
            this.inbound.length = 0;
            this.emit('close');
        }
        return this;
    }

    receive(command: string, payload: Buffer = Buffer.alloc(0)): void {
        const frame = createBitcoinP2pMessage(command, payload, MAGIC);
        if (this.paused) this.inbound.push(frame);
        else this.emit('data', frame);
    }

    messages(): Array<{ command: string; payload: Buffer }> {
        return this.frames.map(frame => parseBitcoinP2pFrame(frame, MAGIC));
    }
}

describe('P2P connection lifecycle', () => {
    let service: BitcoinP2pFastService;
    let lifetime: AbortController;
    let sockets: TestSocket[];
    let events: BitcoinP2pPeerEvent[];
    let task: Promise<void> | undefined;
    let getConfig: jest.Mock;

    beforeEach(() => {
        configurePoolLogging('info');
        jest.useFakeTimers();
        sockets = [];
        events = [];
        task = undefined;
        lifetime = new AbortController();
        getConfig = jest.fn((key: string) => {
            if (key !== 'NETWORK') throw new Error(`Unexpected P2P configuration read: ${key}`);
            return 'regtest';
        });
        jest.spyOn(net, 'createConnection').mockImplementation(() => {
            const socket = new TestSocket();
            sockets.push(socket);
            return socket as unknown as net.Socket;
        });
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        capturePoolLogWrites();
        service = new BitcoinP2pFastService({ get: getConfig } as unknown as ConfigService);
        service.events$.subscribe(event => events.push(event));
    });

    afterEach(async () => {
        lifetime.abort();
        service.onModuleDestroy();
        await task;
        await flushPoolLogs();
        configurePoolLogging('info');
        expect(getConfig.mock.calls.every(([key]) => key === 'NETWORK')).toBe(true);
        expect(jest.getTimerCount()).toBe(0);
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    it('times out TCP at five seconds and reconnects after three seconds', async () => {
        task = service.runPeer(PEER, lifetime.signal);
        expect(sockets).toHaveLength(1);
        await jest.advanceTimersByTimeAsync(4999);
        expect(events.filter(event => event.state === 'failed')).toHaveLength(0);
        await jest.advanceTimersByTimeAsync(1);
        expect(events.filter(event => event.state === 'failed')).toHaveLength(1);
        expect(sockets[0].destroyed).toBe(true);
        await jest.advanceTimersByTimeAsync(2999);
        expect(sockets).toHaveLength(1);
        await jest.advanceTimersByTimeAsync(1);
        expect(sockets).toHaveLength(2);
        expect(events.filter(event => event.state === 'connecting')).toHaveLength(2);
    });

    it('logs peer handshake metadata only after becoming ready and summarizes failed retries', async () => {
        configurePoolLogging('debug');
        const logs = jest.spyOn(console, 'log').mockImplementation();
        task = service.runPeer(PEER, lifetime.signal);
        sockets[0].emit('connect');
        await flushMessages();
        sockets[0].receive('version', buildVersionPayload(123));
        await flushMessages();
        expect(logs.mock.calls.some(([line]) => line.includes('peer_ready'))).toBe(false);
        sockets[0].receive('verack');
        await flushMessages();
        await flushPoolLogs();
        const ready = logs.mock.calls.find(([line]) => line.includes('peer_ready'))?.[0];
        expect(ready).toContain(`peer="${PEER}"`);
        expect(ready).toContain('protocol_version=70016');
        expect(ready).toContain('start_height=123');
        sockets[0].destroy();
        await flushMessages();
        await flushPoolLogs();
        expect(logs).toHaveBeenCalledWith(expect.stringContaining('DEBUG [p2p] peer_session_failed'));
        expect(logs).toHaveBeenCalledWith(expect.stringContaining('retry_ms=3000'));
        expect(console.warn).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(8000);
        await flushPoolLogs();
        expect(logs.mock.calls.filter(([line]) => line.includes('peer_session_failed'))).toHaveLength(1);
    });

    it.each(['info', 'warn', 'error'])('keeps connection/ready/failure logs disabled at %s without changing peer events', async level => {
        configurePoolLogging(level);
        const logs = jest.spyOn(console, 'log').mockImplementation();
        task = service.runPeer(PEER, lifetime.signal);
        sockets[0].emit('connect');
        await flushMessages();
        sockets[0].receive('version', buildVersionPayload(123));
        sockets[0].receive('verack');
        await flushMessages();
        expect(events.some(event => event.state === 'connected')).toBe(true);
        sockets[0].destroy();
        await flushMessages();
        expect(events.some(event => event.state === 'failed')).toBe(true);
        await flushPoolLogs();
        const visible = [...logs.mock.calls, ...(console.warn as jest.Mock).mock.calls].map(([line]) => line as string);
        expect(visible.filter(line => /peer_connecting|peer_ready|peer_session_failed/.test(line))).toEqual([]);
    });

    it('allows fifteen seconds for version/verack after TCP connects', async () => {
        task = service.runPeer(PEER, lifetime.signal);
        sockets[0].emit('connect');
        await flushMessages();
        expect(sockets[0].messages().map(message => message.command)).toEqual(['version']);
        await jest.advanceTimersByTimeAsync(14999);
        expect(events.filter(event => event.state === 'failed')).toHaveLength(0);
        sockets[0].receive('version', buildVersionPayload(0));
        await flushMessages();
        expect(sockets[0].messages().map(message => message.command)).toEqual(['version', 'verack']);
        await jest.advanceTimersByTimeAsync(1);
        expect(events.find(event => event.state === 'failed')?.error).toContain('waiting for verack after 15 seconds');
        expect(sockets[0].destroyed).toBe(true);
    });

    it('times out an independent TCP probe at fifteen seconds', async () => {
        let failure: Error | undefined;
        let finished = false;
        const probe = service.probePeer(PEER, lifetime.signal).then(
            () => { finished = true; },
            error => { failure = error; finished = true; },
        );
        await jest.advanceTimersByTimeAsync(14999);
        expect(finished).toBe(false);
        expect(sockets[0].destroyed).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        await probe;
        expect(failure?.message).toBe('TCP connect timed out after 15 seconds');
        expect(sockets[0].destroyed).toBe(true);
    });

    it('accepts handshake payloads and ignores duplicate handshake commands', async () => {
        task = service.runPeer(PEER, lifetime.signal);
        const socket = sockets[0];
        socket.emit('connect');
        await flushMessages();
        socket.receive('version');
        socket.receive('version', buildVersionPayload(0));
        await flushMessages();
        expect(socket.messages().filter(message => message.command === 'verack')).toHaveLength(1);
        socket.receive('verack', Buffer.from([1]));
        socket.receive('verack');
        await flushMessages();
        expect(events.filter(event => event.state === 'connected')).toHaveLength(1);
        expect(socket.messages().filter(message => message.command === 'sendcmpct')).toHaveLength(1);
        expect(socket.messages().filter(message => message.command === 'sendheaders')).toHaveLength(1);
        expect(events.filter(event => event.state === 'failed')).toHaveLength(0);
    });

    it('keeps a ready session without sending periodic ping and still replies with pong', async () => {
        task = service.runPeer(PEER, lifetime.signal);
        const socket = sockets[0];
        socket.emit('connect');
        await flushMessages();
        socket.receive('version', buildVersionPayload(0));
        await flushMessages();
        expect(socket.messages().map(message => message.command)).toEqual(['version', 'verack']);
        socket.receive('verack');
        await flushMessages();
        expect(events.filter(event => event.state === 'connected')).toHaveLength(1);
        await jest.advanceTimersByTimeAsync(180000);
        expect(socket.messages().some(message => message.command === 'ping')).toBe(false);
        expect(events.filter(event => event.state === 'failed')).toHaveLength(0);
        const nonce = Buffer.alloc(8, 7);
        socket.receive('ping', nonce);
        await flushMessages();
        expect(socket.messages().filter(message => message.command === 'pong')).toEqual([{ command: 'pong', payload: nonce }]);
    });

    it('starts the fifteen-second handshake deadline only after the initial version write completes', async () => {
        task = service.runPeer(PEER, lifetime.signal);
        const socket = sockets[0];
        socket.holdWrites('version');
        socket.emit('connect');
        await flushMessages();
        await jest.advanceTimersByTimeAsync(4000);
        expect(events.filter(event => event.state === 'failed')).toHaveLength(0);
        socket.releaseWrite('version');
        await flushMessages();
        await jest.advanceTimersByTimeAsync(14999);
        expect(events.filter(event => event.state === 'failed')).toHaveLength(0);
        await jest.advanceTimersByTimeAsync(1);
        expect(events.find(event => event.state === 'failed')?.error).toContain('waiting for version after 15 seconds');
    });

    it('waits for sendcmpct and then sendheaders to finish before reporting ready', async () => {
        task = service.runPeer(PEER, lifetime.signal);
        const socket = sockets[0];
        socket.holdWrites('sendcmpct');
        socket.holdWrites('sendheaders');
        socket.emit('connect');
        await flushMessages();
        socket.receive('verack');
        await flushMessages();
        expect(socket.messages().map(message => message.command)).toEqual(['version', 'sendcmpct']);
        expect(events.filter(event => event.state === 'connected')).toHaveLength(0);
        await jest.advanceTimersByTimeAsync(1000);
        socket.releaseWrite('sendcmpct');
        await flushMessages();
        expect(socket.messages().map(message => message.command)).toEqual(['version', 'sendcmpct', 'sendheaders']);
        expect(events.filter(event => event.state === 'connected')).toHaveLength(0);
        await jest.advanceTimersByTimeAsync(1000);
        socket.releaseWrite('sendheaders');
        await flushMessages();
        expect(events.filter(event => event.state === 'connected')).toHaveLength(1);
    });

    it('finishes replying with verack before processing the following verack message', async () => {
        task = service.runPeer(PEER, lifetime.signal);
        const socket = sockets[0];
        socket.holdWrites('verack');
        socket.emit('connect');
        await flushMessages();
        socket.receive('version', buildVersionPayload(0));
        socket.receive('verack');
        await flushMessages();
        expect(socket.messages().map(message => message.command)).toEqual(['version', 'verack']);
        expect(events.filter(event => event.state === 'connected')).toHaveLength(0);
        socket.releaseWrite('verack');
        await flushMessages();
        expect(socket.messages().map(message => message.command)).toEqual(['version', 'verack', 'sendcmpct', 'sendheaders']);
        expect(events.filter(event => event.state === 'connected')).toHaveLength(1);
    });

    it('finishes negotiation writes after verack arrives just before the read deadline', async () => {
        task = service.runPeer(PEER, lifetime.signal);
        const socket = sockets[0];
        socket.holdWrites('sendcmpct');
        socket.emit('connect');
        await flushMessages();
        await jest.advanceTimersByTimeAsync(14500);
        socket.receive('verack');
        await flushMessages();
        await jest.advanceTimersByTimeAsync(1000);
        expect(events.filter(event => event.state === 'failed')).toHaveLength(0);
        expect(events.filter(event => event.state === 'connected')).toHaveLength(0);
        socket.releaseWrite('sendcmpct');
        await flushMessages();
        expect(events.filter(event => event.state === 'connected')).toHaveLength(1);
    });

    it.each(['sendcmpct', 'sendheaders'])('does not report ready when %s fails and reconnects after three seconds', async command => {
        task = service.runPeer(PEER, lifetime.signal);
        const socket = sockets[0];
        socket.holdWrites(command);
        socket.emit('connect');
        await flushMessages();
        socket.receive('verack');
        await flushMessages();
        expect(events.filter(event => event.state === 'connected')).toHaveLength(0);
        socket.releaseWrite(command, new Error(`${command} failed`));
        await flushMessages();
        expect(events.filter(event => event.state === 'connected')).toHaveLength(0);
        expect(events.find(event => event.state === 'failed')?.error).toBe(`${command} failed`);
        expect(socket.destroyed).toBe(true);
        await jest.advanceTimersByTimeAsync(2999);
        expect(sockets).toHaveLength(1);
        await jest.advanceTimersByTimeAsync(1);
        expect(sockets).toHaveLength(2);
    });
});
