import { ConfigService } from '@nestjs/config';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { BehaviorSubject, Observable } from 'rxjs';
import { miningFixture } from '../../test/helpers/mining-fixture';
import { StratumV1Client } from './StratumV1Client';
import { flushPoolLogs } from '../utils/pool-logger';
import { capturePoolLogWrites } from '../../test/helpers/logging';

const address = 'tb1qumezefzdeqqwn5zfvgdrhxjzc5ylr39uhuxcz4';

class QueuedSocket extends EventEmitter {
    destroyed = false;
    writableEnded = false;
    writableLength = 0;
    holdWrites = false;
    callbacks: Array<(error?: Error) => void> = [];
    write = jest.fn((_message: string, callback?: (error?: Error) => void) => {
        if (this.holdWrites) this.callbacks.push(callback);
        else callback?.();
        return true;
    });
    destroy = jest.fn(() => { this.destroyed = true; this.emit('close'); });
    pause = jest.fn();
    resume = jest.fn();
}

describe('Stratum bounded job delivery', () => {
    let client: any;
    let socket: QueuedSocket;
    let jobs: any;
    let template: any;

    beforeEach(async () => {
        // Count mining write/watchdog timers, independently of the asynchronous diagnostic drain.
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'clearImmediate'] });
        jest.spyOn(console, 'log').mockImplementation();
        jest.spyOn(console, 'warn').mockImplementation();
        capturePoolLogWrites();
        ({ jobs, template } = await miningFixture());
        await flushPoolLogs();
        socket = new QueuedSocket();
        client = new StratumV1Client(socket as unknown as Socket, jobs,
            { submit: jest.fn() } as any,
            { delete: jest.fn() } as any,
            {} as any, new ConfigService({ NETWORK: 'testnet' }), {} as any);
        client.clientSubscription = { userAgent: 'queue-test' };
        client.clientAuthorization = { address, worker: 'queue' };
        client.usedSuggestedDifficulty = true;
        client.statistics = { getSuggestedDifficulty: jest.fn().mockReturnValue(null), resetVardiffWindow: jest.fn() };
    });

    afterEach(async () => {
        await client.destroy();
        jobs.onModuleDestroy();
        await flushPoolLogs();
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    function publish(id: string, changes = {}) {
        const next = { ...template, blockData: { ...template.blockData, id, clearJobs: false, ...changes } };
        jobs.publish(next);
        return next;
    }

    async function blockInitialJob() {
        socket.holdWrites = true;
        await client.initStratum();
        await Promise.resolve();
        expect(client.pendingWrites.size).toBe(1);
        expect(client.pendingJobWriteCount).toBe(0);
    }

    function releaseWrite() {
        socket.holdWrites = false;
        socket.callbacks.shift()?.();
    }

    it('keeps one ID-only pending job under sustained updates and inherits a superseded clean flag', async () => {
        await blockInitialJob();
        const firstJob = Object.values(jobs.jobs)[0] as any;
        for (let index = 0; index < 1000; index++) {
            publish(`queued-${index}`, { clearJobs: index === 0 });
            await Promise.resolve();
            expect(client.pendingJobWriteCount).toBe(1);
        }
        expect(client.pendingJobWrite).toEqual({ templateId: 'queued-999' });
        expect(socket.destroy).not.toHaveBeenCalled();
        releaseWrite();
        await client.jobWrites;
        const messages = socket.write.mock.calls.map(([message]) => JSON.parse(message));
        expect(messages).toHaveLength(2);
        expect(jobs.getJobById(messages[1].params[0]).jobTemplateId).toBe('queued-999');
        expect(messages[1].params[8]).toBe(true);
        expect(firstJob.difficulty).toBe(client.sessionDifficulty);
        expect(client.pendingJobWriteCount).toBe(0);
        expect(client.jobWriteActive).toBe(false);
        expect(jest.getTimerCount()).toBe(1); // VarDiff watchdog only.
    });

    it('coalesces a synchronous public-template burst before connection fan-out', async () => {
        await blockInitialJob();
        const send = jest.spyOn(client, 'sendNewMiningJob').mockResolvedValue(true);
        for (let index = 0; index < 1000; index++) publish(`burst-${index}`);
        expect(client.pendingJobWriteCount).toBe(0);
        await Promise.resolve();
        expect(client.pendingJobWrite).toEqual({ templateId: 'burst-999' });
        releaseWrite();
        await client.jobWrites;
        expect(send).toHaveBeenCalledTimes(1);
        expect((send.mock.calls[0][0] as any).blockData.id).toBe('burst-999');
        expect(client.pendingJobWriteCount).toBe(0);
        publish('after-drain');
        await Promise.resolve();
        await client.jobWrites;
        expect((send.mock.calls.at(-1)[0] as any).blockData.id).toBe('after-drain');
    });

    it('skips expired IDs without losing clean invalidation for the next retained template', async () => {
        await blockInitialJob();
        publish('expired', { clearJobs: true });
        await Promise.resolve();
        delete jobs.blocks.expired;
        releaseWrite();
        await client.jobWrites;
        const send = jest.spyOn(client, 'sendNewMiningJob').mockResolvedValue(true);
        const retained = publish('retained');
        await Promise.resolve();
        await client.jobWrites;
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith(retained, true);
    });

    it('writes pending difficulty, version mask and latest notify as one ordered job batch', async () => {
        client.versionRollingEnabled = true;
        client.clientConfiguration = { negotiatedMask: 0x1fffe000 };
        client.advertisedVersionMask = 0x1fffe000;
        await blockInitialJob();
        publish('required', { versionRequired: 0x2000, clearJobs: true });
        client.statistics.getSuggestedDifficulty.mockReturnValueOnce(50);
        client.checkDifficulty();
        publish('latest', { versionRequired: 0x2000 });
        await Promise.resolve();
        releaseWrite();
        await client.jobWrites;
        const messages = socket.write.mock.calls.map(([message]) => JSON.parse(message));
        expect(messages.map(message => message.method)).toEqual(['mining.notify',
            'mining.set_difficulty', 'mining.set_version_mask', 'mining.notify']);
        expect(messages[1].params).toEqual([50]);
        expect(messages[2].params).toEqual(['1fffc000']);
        expect(messages[3].params[8]).toBe(true);
        expect(jobs.getJobById(messages[3].params[0]).difficulty).toBe(50);
        expect(client.statistics.resetVardiffWindow).toHaveBeenCalledTimes(1);
        expect(socket.destroy).not.toHaveBeenCalled();
    });

    it('cancels pending write timers and queued jobs immediately on a remote close', async () => {
        await blockInitialJob();
        publish('discarded');
        socket.destroyed = true;
        socket.emit('close');
        expect(client.closed).toBe(true);
        expect(client.pendingJobWriteCount).toBe(0);
        expect(client.pendingWrites.size).toBe(0);
        expect(client.stratumSubscription.closed).toBe(true);
        expect(jest.getTimerCount()).toBe(0);
        await client.jobWrites;
        releaseWrite();
        expect(socket.write).toHaveBeenCalledTimes(1);
        expect(Object.values(jobs.jobs)).toEqual([]);
    });

    it('stops connection work once across disconnect, close and cleanup, with a final owner cleanup', async () => {
        await blockInitialJob();
        const removeOwner = jest.spyOn(jobs, 'removeJobsForOwner');
        client.disconnect();
        const clearedBuffer = client.buffer;
        const clearedMessages = client.messages;
        client.stopConnectionWork();
        client.stopConnectionWork();
        expect(removeOwner).toHaveBeenCalledTimes(1);
        expect(client.buffer).toBe(clearedBuffer);
        expect(client.messages).toBe(clearedMessages);
        const destroying = client.destroy();
        expect(removeOwner).toHaveBeenCalledTimes(1);
        await destroying;
        expect(removeOwner).toHaveBeenCalledTimes(2);
        expect(Object.values(jobs.jobs)).toEqual([]);
    });

    it('unsubscribes an availability stream that emits unavailable synchronously in the constructor', async () => {
        const availability = new BehaviorSubject(false);
        jobs.availability$ = availability.asObservable();
        const unavailableSocket = new QueuedSocket();
        const unavailable: any = new StratumV1Client(unavailableSocket as unknown as Socket, jobs,
            {} as any, {} as any, {} as any, new ConfigService({ NETWORK: 'testnet' }), {} as any);
        try {
            expect(unavailable.closed).toBe(true);
            expect(unavailableSocket.destroy).toHaveBeenCalledTimes(1);
            expect(unavailable.availabilitySubscription.closed).toBe(true);
            expect(availability.observers).toHaveLength(0);
        } finally {
            await unavailable.destroy();
            availability.complete();
        }
    });

    it('does not add owner jobs when a successful mask write resumes after disconnect', async () => {
        client.versionRollingEnabled = true;
        client.clientConfiguration = { negotiatedMask: 0x1fffe000 };
        client.advertisedVersionMask = 0;
        await blockInitialJob();
        expect(JSON.parse(socket.write.mock.calls[0][0]).method).toBe('mining.set_version_mask');
        releaseWrite();
        await client.destroy();
        expect(Object.values(jobs.jobs)).toEqual([]);
        expect(socket.write).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(0);
    });

    it('disconnects on the existing write deadline and drains cancelled work without orphan timers', async () => {
        await blockInitialJob();
        publish('discarded');
        await jest.advanceTimersByTimeAsync(10000);
        await client.jobWrites;
        expect(socket.destroy).toHaveBeenCalledTimes(1);
        expect(client.pendingJobWriteCount).toBe(0);
        expect(client.pendingWrites.size).toBe(0);
        expect(jest.getTimerCount()).toBe(0);
        expect(Object.values(jobs.jobs)).toEqual([]);
    });

    it('clears write timers when socket.write throws synchronously', async () => {
        socket.write.mockImplementationOnce(() => { throw new Error('socket closed'); });
        expect(await client.write('message\n')).toBe(false);
        expect(socket.destroy).toHaveBeenCalledTimes(1);
        expect(client.pendingWrites.size).toBe(0);
        expect(jest.getTimerCount()).toBe(0);
    });

    it('holds a pending difficulty without subscribing for or resending the current template', async () => {
        await client.initStratum();
        await client.jobWrites;
        const subscribed = jest.fn();
        jobs.newMiningJob$ = new Observable(() => { subscribed(); });
        const written = socket.write.mock.calls.length;
        client.statistics.getSuggestedDifficulty.mockReturnValueOnce(50);
        client.checkDifficulty();
        expect(client.pendingDifficulty).toBe(50);
        expect(client.pendingJobWriteCount).toBe(0);
        expect(socket.write).toHaveBeenCalledTimes(written);
        expect(subscribed).not.toHaveBeenCalled();
        client.checkDifficulty();
        expect(client.statistics.getSuggestedDifficulty).toHaveBeenCalledTimes(1);
        await client.destroy();
        expect(client.pendingDifficulty).toBeUndefined();
        expect(client.jobWriteActive).toBe(false);
        expect(jest.getTimerCount()).toBe(0);
    });
});
