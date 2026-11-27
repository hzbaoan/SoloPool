import fs = require('node:fs');
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { Subject } from 'rxjs';
import * as bitcoin from 'bitcoinjs-lib';
import { ConfigService } from '@nestjs/config';
import { StratumV1Client } from '../models/StratumV1Client';
import { configurePoolLogging, flushPoolLogs } from '../utils/pool-logger';
import { parseBitcoinP2pHeader } from './bitcoin-p2p-fast.service';
import { StratumV1JobsService } from './stratum-v1-jobs.service';
import { capturePoolLogWrites } from '../../test/helpers/logging';

const first = parseBitcoinP2pHeader(Buffer.from(
    '010000006fe28c0ab6f1b372c1a6a246ae63f74f931e8365e15a089c68d6190000000000' +
    '982051fd1e4ba744bbbe680e1fee14677ba1a3c3540bf7b1cdb606e857233e0e61bc6649ffff001d01e36299', 'hex'), 'node.example:8333');

class MinerSocket extends EventEmitter {
    destroyed = false;
    writableEnded = false;
    writableLength = 0;
    readonly messages: any[] = [];
    write(message: string, done?: () => void): boolean { this.messages.push(JSON.parse(message)); done?.(); return true; }
    destroy(): void { this.destroyed = true; this.emit('close'); }
}

describe('Mining does not wait for diagnostic output', () => {
    it.each(['info', 'debug'])('sends a fast job to every miner before log I/O at %s level, even with a stalled sink', async level => {
        configurePoolLogging(level);
        await flushPoolLogs();
        jest.spyOn(console, 'log').mockImplementation();
        jest.spyOn(console, 'warn').mockImplementation();
        const writer = capturePoolLogWrites();
        const normalWrite = writer.getMockImplementation();
        const templates = new Subject<any>();
        const announcements = new Subject<any>();
        const peer = { announcements$: announcements.asObservable(), setLocalTip: jest.fn(), setAuthoritativeTip: jest.fn() };
        const config = new ConfigService({ NETWORK: 'mainnet' });
        const jobs = new StratumV1JobsService({ blockTemplate$: templates.asObservable() } as any, peer as any, config);
        const clients: any[] = [];
        let release: () => void;
        let pending: Promise<void>;
        try {
            templates.next({ version: 0x20000000, previousblockhash: first.previousBlockHash, transactions: [],
                vbrequired: 0, height: 1, coinbasevalue: 5000000000, bits: '1d00ffff',
                target: (0xffffn << 208n).toString(16).padStart(64, '0'), mintime: first.time, curtime: first.time });
            await Promise.resolve();
            const address = bitcoin.payments.p2wpkh({ hash: Buffer.alloc(20, 1) }).address;
            for (let i = 0; i < 32; i++) {
                const socket = new MinerSocket();
                const client: any = new StratumV1Client(socket as unknown as Socket, jobs, {} as any, {} as any, {} as any, config, {} as any);
                client.extraNonceAndSessionId = i.toString(16).padStart(16, '0');
                client.clientAuthorization = { address, worker: 'worker' };
                client.stratumInitialized = true;
                client.stratumSubscription = jobs.newMiningJob$.subscribe(template =>
                    client.enqueueJobWrite({ templateId: template.blockData.id }, template.blockData.clearJobs));
                clients.push(client);
            }
            await Promise.all(clients.map(client => client.jobWrites));
            await flushPoolLogs();
            writer.mockClear();
            announcements.next({ ...first, height: 1 });
            expect(peer.setLocalTip).toHaveBeenLastCalledWith(first.blockHash, 1);
            await Promise.resolve();
            await Promise.all(clients.map(client => client.jobWrites));
            expect(writer).not.toHaveBeenCalled();
            for (const client of clients) {
                const notify = (client.socket as MinerSocket).messages.at(-1);
                expect(notify.method).toBe('mining.notify');
                expect(notify.params[8]).toBe(true);
                expect(jobs.getJobById(notify.params[0]).jobTemplateId).toBe('2');
            }
            writer.mockImplementation(((_fd, buffer, _offset, length, _position, callback) => {
                release = () => callback(null, length, buffer);
            }) as typeof fs.write);
            pending = flushPoolLogs(); // Simulate a logging destination that never completes by itself.
            await clients[0].sendNewMiningJob(jobs.getJobTemplateById('2'));
            expect((clients[0].socket as MinerSocket).messages).toHaveLength(3);
            expect(writer).toHaveBeenCalledTimes(1);
        } finally {
            writer.mockImplementation(normalWrite);
            release?.();
            await pending;
            await Promise.all(clients.map(client => client.destroy()));
            jobs.onModuleDestroy();
            await flushPoolLogs();
            configurePoolLogging('info');
            jest.restoreAllMocks();
        }
    });
});
