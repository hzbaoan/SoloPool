import { ConfigService } from '@nestjs/config';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import * as bitcoinjs from 'bitcoinjs-lib';
import { miningFixture } from '../../test/helpers/mining-fixture';
import { MiningJob } from './MiningJob';
import { StratumV1Client } from './StratumV1Client';
import { StratumV1ClientStatistics } from './StratumV1ClientStatistics';
import { MiningSubmitMessage } from './stratum-messages/MiningSubmitMessage';
import { SuggestDifficulty } from './stratum-messages/SuggestDifficultyMessage';
import { DifficultyUtils } from '../utils/difficulty.utils';

const address = 'tb1qumezefzdeqqwn5zfvgdrhxjzc5ylr39uhuxcz4';
const extranonceWidths = [1, 2, 3, 4].flatMap(extraNonce1Bytes =>
    Array.from({ length: 8 }, (_, index) => ({ extraNonce1Bytes, extraNonce2Bytes: index + 1 })));

class TestSocket extends EventEmitter {
    destroyed = false;
    writableEnded = false;
    writableLength = 0;
    write = jest.fn((_message, callback) => { callback?.(); return true; });
    destroy = jest.fn(() => { this.destroyed = true; });
    pause = jest.fn();
    resume = jest.fn();
}

describe('StratumV1Client safety and solo accounting', () => {
    let socket: TestSocket;
    let client: any;
    let jobs: any;
    let template: any;
    let repository: any;
    let statistics: any;
    let minerStatistics: any;
    let blockSubmitter: any;
    let config: ConfigService;

    beforeEach(async () => {
        ({ jobs, template } = await miningFixture());
        socket = new TestSocket();
        repository = { insert: jest.fn(async entity => ({ ...entity })), delete: jest.fn(),
            heartbeat: jest.fn(), updateBestDifficulty: jest.fn() };
        statistics = { insert: jest.fn(), update: jest.fn() };
        minerStatistics = { getStatistics: jest.fn().mockResolvedValue({ bestDifficulty: 0 }),
            updateBestDifficulty: jest.fn(), resetBestDifficultyAndShares: jest.fn() };
        blockSubmitter = { submit: jest.fn().mockResolvedValue(undefined) };
        config = { get: key => key === 'NETWORK' ? 'testnet' : undefined } as ConfigService;
        client = new StratumV1Client(socket as unknown as Socket, jobs, blockSubmitter, repository, statistics,
            config, minerStatistics);
        client.extraNonceAndSessionId = '0102030405060708';
        client.clientAuthorization = { address, worker: 'worker' };
        client.clientSubscription = { userAgent: 'test' };
        client.statistics = new StratumV1ClientStatistics(statistics);
        client.stratumInitialized = true;
        client.sessionStart = new Date();
    });
    afterEach(async () => { await client.destroy(); });

    function createJob(owner = client.connectionId, difficulty = 1e-100, mask = 0) {
        const job = new MiningJob(config, bitcoinjs.networks.testnet, 'a', address, template, owner, difficulty, mask);
        jobs.addJob(job);
        return job;
    }
    function submit(nonce = '12345678', versionMask = '00000000') {
        return Object.assign(new MiningSubmitMessage(), { id: 1, userId: `${address}.worker`, jobId: 'a',
            extraNonce2: '11223344', ntime: template.block.timestamp.toString(16), nonce, versionMask });
    }

    it('rejects jobs belonging to another connection before any hashing, RPC, or DB work', async () => {
        createJob('another-connection');
        expect(await client.handleMiningSubmission(submit())).toBe(false);
        expect(repository.insert).not.toHaveBeenCalled();
        expect(blockSubmitter.submit).not.toHaveBeenCalled();
        expect(JSON.parse(socket.write.mock.calls[0][0]).error[0]).toBe(21);
    });

    it('rejects version bits outside the negotiated mask before hashing', async () => {
        createJob();
        expect(await client.handleMiningSubmission(submit('12345678', '00002000'))).toBe(false);
        expect(repository.insert).not.toHaveBeenCalled();
    });

    const configureVersionRolling = () => JSON.stringify({ id: 7, method: 'mining.configure',
        params: [['version-rolling'], { 'version-rolling.mask': '1fffe000' }] });

    async function configureClientRolling() {
        const authorization = client.clientAuthorization;
        client.clientAuthorization = undefined;
        client.stratumInitialized = false;
        try { await client.handleMessage(configureVersionRolling()); }
        finally { client.clientAuthorization = authorization; client.stratumInitialized = true; }
    }

    it('negotiates a BIP310 mask that excludes the current template required bits', async () => {
        template.block.version = 0x20006000;
        template.blockData.versionRequired = 0x2000;
        await configureClientRolling();
        expect(JSON.parse(socket.write.mock.calls.at(-1)[0]).result)
            .toEqual({ 'version-rolling': true, 'version-rolling.mask': '1fffc000' });
        await client.sendNewMiningJob(template);
        const notify = JSON.parse(socket.write.mock.calls.at(-1)[0]);
        expect(jobs.getJobById(notify.params[0]).versionRollingMask).toBe(0x1fffc000);
    });

    it('treats BIP310 min-bit-count as diagnostic while preserving required bits and rejecting out-of-mask submissions', async () => {
        template.block.version = 0x20006000;
        template.blockData.versionRequired = 0x2000;
        const authorization = client.clientAuthorization;
        client.clientAuthorization = undefined;
        client.stratumInitialized = false;
        try {
            await client.handleMessage(JSON.stringify({ id: 8, method: 'mining.configure',
                params: [['version-rolling'], { 'version-rolling.mask': '00006000', 'version-rolling.min-bit-count': 32 }] }));
        } finally { client.clientAuthorization = authorization; client.stratumInitialized = true; }
        expect(JSON.parse(socket.write.mock.calls.at(-1)[0]).result)
            .toEqual({ 'version-rolling': true, 'version-rolling.mask': '00004000' });
        client.sessionDifficulty = 1e-100;
        await client.sendNewMiningJob(template);
        const jobId = JSON.parse(socket.write.mock.calls.at(-1)[0]).params[0];
        const job = jobs.getJobById(jobId);
        expect(job.versionRollingMask).toBe(0x4000);
        expect(await client.handleMiningSubmission(Object.assign(submit('12345678', '00002000'), { jobId }))).toBe(false);
        expect(await client.handleMiningSubmission(Object.assign(submit('12345678', '00004000'), { jobId }))).toBe(true);
        expect(job.buildHeader(template, 0, 0x4000, client.extraNonceAndSessionId, '11223344', template.block.timestamp)
            .readUInt32LE(0) & 0x2000).toBe(0x2000);
    });

    it('announces changed version masks before clean jobs and retires jobs using the previous connection mask', async () => {
        client.sessionDifficulty = 1e-100;
        await configureClientRolling();
        await client.sendNewMiningJob(template);
        const oldId = JSON.parse(socket.write.mock.calls.at(-1)[0]).params[0];
        const oldJob = jobs.getJobById(oldId);
        const next = { ...template, block: Object.assign(new bitcoinjs.Block(), template.block,
            { version: 0x20006000 }), blockData: { ...template.blockData, id: 'required', versionRequired: 0x2000 } };
        jobs.publish(next);
        socket.write.mockClear();
        await client.sendNewMiningJob(next);
        const messages = socket.write.mock.calls.map(([message]) => JSON.parse(message));
        expect(messages.map(message => message.method)).toEqual(['mining.set_version_mask', 'mining.notify']);
        expect(messages[0].params).toEqual(['1fffc000']);
        expect(messages[1].params[8]).toBe(true);
        const newId = messages[1].params[0];
        expect(jobs.getJobById(newId).versionRollingMask).toBe(0x1fffc000);
        expect(oldJob.versionRollingMask).toBe(0x1fffe000);
        expect(jobs.getJobById(oldId)).toBeUndefined();
        const hashing = jest.spyOn(DifficultyUtils, 'calculateDifficulty');
        try {
            expect(await client.handleMiningSubmission(Object.assign(submit('12345678', '00002000'), { jobId: newId })))
                .toBe(false);
            expect(hashing).not.toHaveBeenCalled();
            expect(await client.handleMiningSubmission(Object.assign(submit('12345678', '00002000'), { jobId: oldId })))
                .toBe(false);
            expect(JSON.parse(socket.write.mock.calls.at(-1)[0]).error[0]).toBe(21);
            expect(await client.handleMiningSubmission(Object.assign(submit('12345678', '00004000'), { jobId: newId })))
                .toBe(true);
            expect(hashing).toHaveBeenCalledTimes(1);
        } finally { hashing.mockRestore(); }
        socket.write.mockClear();
        await client.sendNewMiningJob(next);
        expect(socket.write.mock.calls.map(([message]) => JSON.parse(message).method)).toEqual(['mining.notify']);
        expect(jobs.getJobById(newId)).toBeDefined();
        socket.write.mockClear();
        await client.sendNewMiningJob(template);
        expect(socket.write.mock.calls.map(([message]) => JSON.parse(message).method))
            .toEqual(['mining.set_version_mask', 'mining.notify']);
        expect(JSON.parse(socket.write.mock.calls[0][0]).params).toEqual(['1fffe000']);
        expect(JSON.parse(socket.write.mock.calls[1][0]).params[8]).toBe(true);
        expect(jobs.getJobById(newId)).toBeUndefined();
    });

    it('can temporarily disable rolling without exposing required bits and leaves ordinary miners unchanged', async () => {
        await client.sendNewMiningJob(template);
        expect(socket.write.mock.calls.map(([message]) => JSON.parse(message).method)).toEqual(['mining.notify']);
        await configureClientRolling();
        template.block.version = 0x3fffe000;
        template.blockData.versionRequired = 0x1fffe000;
        socket.write.mockClear();
        await client.sendNewMiningJob(template);
        const messages = socket.write.mock.calls.map(([message]) => JSON.parse(message));
        expect(messages.map(message => message.method)).toEqual(['mining.set_version_mask', 'mining.notify']);
        expect(messages[0].params).toEqual(['00000000']);
        const job = jobs.getJobById(messages[1].params[0]);
        expect(job.versionRollingMask).toBe(0);
        expect(job.buildHeader(template, 0, 0, client.extraNonceAndSessionId, '11223344', template.block.timestamp)
            .readUInt32LE(0)).toBe(0x3fffe000);
    });

    it('accepts valid work using its job difficulty even after session difficulty changes', async () => {
        createJob();
        client.sessionDifficulty = 1e100;
        expect(await client.handleMiningSubmission(submit())).toBe(true);
        expect(statistics.insert).toHaveBeenCalledWith(expect.objectContaining({ shares: 1e-100 }));
    });

    it('canonicalizes equivalent hexadecimal submissions to reject duplicates', async () => {
        createJob();
        expect(await client.handleMiningSubmission(submit('abcdef01'))).toBe(true);
        expect(typeof [...client.miningSubmissionHashes][0]).toBe('bigint');
        expect([...client.submissionHashesByTemplate.get(template.blockData.id)])
            .toEqual([...client.miningSubmissionHashes]);
        expect(await client.handleMiningSubmission(submit('ABCDEF01'))).toBe(false);
        expect(JSON.parse(socket.write.mock.calls.at(-1)[0]).error[0]).toBe(22);
    });

    it('keeps accepted-share ownership when a clean notification retains the old job', async () => {
        await client.initStratum();
        await client.jobWrites;
        createJob();
        expect(await client.handleMiningSubmission(submit())).toBe(true);

        const next = { ...template, block: Object.assign(new bitcoinjs.Block(), template.block,
            { prevHash: Buffer.alloc(32, 0x11) }), blockData: { ...template.blockData,
            id: 'b', height: template.blockData.height + 1, clearJobs: true } };
        jobs.publish(next);
        await Promise.resolve();
        await client.jobWrites;

        expect(jobs.getJobById('a')).toBeDefined();
        expect(await client.handleMiningSubmission(submit())).toBe(false);
        expect(JSON.parse(socket.write.mock.calls.at(-1)[0]).error[0]).toBe(22);
        await client.statistics.flush(client.entity);
        expect(statistics.update).toHaveBeenLastCalledWith(expect.objectContaining({ acceptedCount: 1 }));
    });

    it('rejects the same header submitted under a second job ID for one template', async () => {
        const first = createJob();
        const second = new MiningJob(config, bitcoinjs.networks.testnet, 'b', address, template,
            client.connectionId, first.difficulty);
        jobs.addJob(second);
        expect(await client.handleMiningSubmission(submit())).toBe(true);
        expect(await client.handleMiningSubmission(Object.assign(submit(), { jobId: 'b' }))).toBe(false);
        expect(JSON.parse(socket.write.mock.calls.at(-1)[0]).error[0]).toBe(22);
    });

    it('prunes share ownership only after its template is no longer retained', async () => {
        createJob();
        expect(await client.handleMiningSubmission(submit())).toBe(true);
        expect(client.miningSubmissionHashes.size).toBe(1);
        const next = { ...template, blockData: { ...template.blockData, id: 'b', clearJobs: false } };
        delete jobs.blocks[template.blockData.id];
        jobs.blocks[next.blockData.id] = next;
        await client.sendNewMiningJob(next);
        expect(client.miningSubmissionHashes.size).toBe(0);
    });

    it('does not fill accepted-share ownership with low-difficulty work', async () => {
        createJob(client.connectionId, 1e100);
        expect(await client.handleMiningSubmission(submit())).toBe(false);
        expect(client.miningSubmissionHashes.size).toBe(0);
    });

    it('submits an exact network-target candidate even below assigned share difficulty, before creating statistics', async () => {
        template.block.bits = 0x207fffff;
        const job = createJob(client.connectionId, 1e100);
        let nonce = 0;
        while (!DifficultyUtils.meetsTarget(DifficultyUtils.calculateDifficulty(job.buildHeader(template, 0,
            nonce, '0102030405060708', '11223344', template.block.timestamp)).hashValue, template.block.bits)) nonce++;
        expect(await client.handleMiningSubmission(submit(nonce.toString(16).padStart(8, '0')))).toBe(false);
        expect(blockSubmitter.submit).toHaveBeenCalledTimes(1);
        expect(blockSubmitter.submit).toHaveBeenCalledWith({ height: template.blockData.height,
            minerAddress: address, worker: 'worker', sessionId: client.extraNonceAndSessionId,
            blockData: expect.any(String) });
        const blockData = blockSubmitter.submit.mock.calls[0][0].blockData;
        expect(bitcoinjs.Block.fromHex(blockData).toBuffer(true)).toEqual(job.buildHeader(template, 0,
            nonce, '0102030405060708', '11223344', template.block.timestamp));
        expect(minerStatistics.resetBestDifficultyAndShares).not.toHaveBeenCalled();
        expect(repository.insert).not.toHaveBeenCalled();
    });

    it('releases candidate ownership when the submission queue rejects the enqueue', async () => {
        template.block.bits = 0x207fffff;
        const job = createJob();
        let nonce = 0;
        while (!DifficultyUtils.meetsTarget(DifficultyUtils.calculateDifficulty(job.buildHeader(template, 0,
            nonce, '0102030405060708', '11223344', template.block.timestamp)).hashValue, template.block.bits)) nonce++;
        const submission = submit(nonce.toString(16).padStart(8, '0'));
        blockSubmitter.submit.mockRejectedValueOnce(new Error('queue closed'));
        await expect(client.handleMiningSubmission(submission)).rejects.toThrow('queue closed');
        expect(client.miningSubmissionHashes.size).toBe(0);
        expect(await client.handleMiningSubmission(submission)).toBe(true);
        expect(blockSubmitter.submit).toHaveBeenCalledTimes(2);
        expect(minerStatistics.resetBestDifficultyAndShares).not.toHaveBeenCalled();
    });

    it('finishes an in-flight candidate enqueue across a coalesced job burst and miner disconnect', async () => {
        template.block.bits = 0x207fffff;
        await client.initStratum();
        await client.jobWrites;
        const job = createJob();
        let nonce = 0;
        while (!DifficultyUtils.meetsTarget(DifficultyUtils.calculateDifficulty(job.buildHeader(template, 0,
            nonce, '0102030405060708', '11223344', template.block.timestamp)).hashValue, template.block.bits)) nonce++;
        let started: () => void;
        let complete: () => void;
        const submitting = new Promise<void>(resolve => { started = resolve; });
        blockSubmitter.submit.mockImplementationOnce(() => new Promise<void>(resolve => {
            complete = resolve;
            started();
        }));
        socket.write.mockImplementationOnce(() => true);
        jobs.publish({ ...template, blockData: { ...template.blockData, id: 'blocked' } });
        await Promise.resolve();
        await Promise.resolve();
        expect(client.pendingWrites.size).toBe(1);
        socket.emit('data', Buffer.from(`${JSON.stringify({ id: 1, method: 'mining.submit', params: [
            `${address}.worker`, 'a', '11223344', template.block.timestamp.toString(16),
            nonce.toString(16).padStart(8, '0'),
        ] })}\n`));
        try {
            await submitting;
            for (let index = 0; index < 65; index++) jobs.publish({ ...template,
                blockData: { ...template.blockData, id: `queued-${index}` } });
            await Promise.resolve();
            expect(client.closed).toBe(false);
            expect(client.pendingJobWriteCount).toBe(1);
            client.disconnect();
            expect(client.closed).toBe(true);
            expect(client.pendingJobWriteCount).toBe(0);
            expect(blockSubmitter.submit).toHaveBeenCalledTimes(1);
            let cleaned = false;
            const destroying = client.destroy().then(() => { cleaned = true; });
            await Promise.resolve();
            expect(cleaned).toBe(false);
            complete();
            await destroying;
            expect(blockSubmitter.submit).toHaveBeenCalledTimes(1);
            expect(client.pendingWrites.size).toBe(0);
            expect(Object.values(jobs.jobs)).toEqual([]);
        } finally {
            complete?.();
        }
    });

    it('enqueues a network candidate even when the ordinary share cache is full', async () => {
        template.block.bits = 0x207fffff;
        const job = createJob(client.connectionId, 1e100);
        let nonce = 0;
        while (!DifficultyUtils.meetsTarget(DifficultyUtils.calculateDifficulty(job.buildHeader(template, 0,
            nonce, '0102030405060708', '11223344', template.block.timestamp)).hashValue, template.block.bits)) nonce++;
        for (let index = 0; index < 65536; index++) client.miningSubmissionHashes.add(-BigInt(index + 1));
        await client.handleMiningSubmission(submit(nonce.toString(16).padStart(8, '0')));
        expect(blockSubmitter.submit).toHaveBeenCalledTimes(1);
        expect(socket.destroy).not.toHaveBeenCalled();
    });

    it('disconnects a non-candidate when retained share ownership is full', async () => {
        createJob();
        for (let index = 0; index < 65536; index++) client.miningSubmissionHashes.add(-BigInt(index + 1));
        const hashing = jest.spyOn(DifficultyUtils, 'calculateDifficulty')
            .mockReturnValue({ submissionDifficulty: 1, hashValue: 1n << 255n });
        try {
            expect(await client.handleMiningSubmission(submit())).toBe(false);
            expect(blockSubmitter.submit).not.toHaveBeenCalled();
            expect(socket.destroy).toHaveBeenCalled();
        } finally { hashing.mockRestore(); }
    });

    it('only creates a heartbeat Date when the heartbeat is due', async () => {
        createJob();
        const NativeDate = Date;
        let constructedDates = 0;
        client.entity = { address, clientName: 'worker', sessionId: client.extraNonceAndSessionId,
            updatedAt: new NativeDate(), bestDifficulty: Number.MAX_VALUE };
        await client.statistics.addShares(client.entity, 1e-100);
        const CountingDate = class extends NativeDate {
            constructor(value?: number) {
                super(value === undefined ? NativeDate.now() : value);
                constructedDates++;
            }
        };
        global.Date = CountingDate as DateConstructor;
        try {
            expect(await client.handleMiningSubmission(submit())).toBe(true);
            expect(constructedDates).toBe(0);
            expect(repository.heartbeat).not.toHaveBeenCalled();
            client.entity.updatedAt = new NativeDate(NativeDate.now() - 60001);
            expect(await client.handleMiningSubmission(submit('87654321'))).toBe(true);
            expect(constructedDates).toBe(1);
            expect(repository.heartbeat).toHaveBeenCalledTimes(1);
            expect(repository.heartbeat.mock.calls[0][4]).toBeInstanceOf(NativeDate);
        } finally { global.Date = NativeDate; }
    });

    it('closes oversized unterminated messages instead of retaining unbounded buffers', () => {
        socket.emit('data', Buffer.alloc(8193, 65));
        expect(socket.destroy).toHaveBeenCalled();
    });

    it('allocates an 8-byte extranonce1 and keeps extranonce2 at 4 bytes', async () => {
        client.sessionStart = undefined;
        client.extraNonceAndSessionId = undefined;
        client.stratumInitialized = false;
        await client.handleMessage(JSON.stringify({ id: 1, method: 'mining.subscribe', params: ['test/1'] }));
        const response = JSON.parse(socket.write.mock.calls[0][0]);
        expect(response.result[1]).toMatch(/^[0-9a-f]{16}$/);
        expect(response.result[2]).toBe(4);
        expect(client.extraNonceAndSessionId).toBe(response.result[1]);
    });

    it('builds mainnet mining work for the bitcoin network alias', async () => {
        client.configService = new ConfigService({ NETWORK: 'bitcoin' });
        const payout = bitcoinjs.payments.p2wpkh({ hash: Buffer.alloc(20, 7), network: bitcoinjs.networks.bitcoin }).address;
        client.clientAuthorization.address = payout;
        await client.sendNewMiningJob(template);
        const notification = JSON.parse(socket.write.mock.calls.at(-1)[0]);
        expect(notification.method).toBe('mining.notify');
        expect(jobs.getJobById(notification.params[0]).payoutAddress).toBe(payout);
    });

    it.each([[1, 1], [8, 8]])('reports configured extranonce widths %i/%i in mining.subscribe', async (ex1Bytes, ex2Bytes) => {
        const configured = new StratumV1Client(socket as unknown as Socket, jobs, blockSubmitter, repository, statistics,
            { get: key => key === 'NETWORK' ? 'testnet' :
                key === 'EXTRANONCE1_BYTES' ? ex1Bytes : key === 'EXTRANONCE2_BYTES' ? ex2Bytes : undefined } as ConfigService,
            minerStatistics);
        await (configured as any).handleMessage(JSON.stringify({ id: 2, method: 'mining.subscribe', params: ['test/1'] }));
        const response = JSON.parse(socket.write.mock.calls.at(-1)[0]);
        expect(response.result[1]).toMatch(new RegExp(`^[0-9a-f]{${ex1Bytes * 2}}$`));
        expect(response.result[2]).toBe(ex2Bytes);
        await configured.destroy();
    });

    it.each(extranonceWidths)('subscribes and parses exact $extraNonce1Bytes/$extraNonce2Bytes byte submissions',
        async ({ extraNonce1Bytes, extraNonce2Bytes }) => {
            for (const versionRolling of [false, true]) {
                const configuredSocket = new TestSocket();
                const settings = new ConfigService({ NETWORK: 'testnet', EXTRANONCE1_BYTES: extraNonce1Bytes,
                    EXTRANONCE2_BYTES: extraNonce2Bytes });
                const configured: any = new StratumV1Client(configuredSocket as unknown as Socket, jobs,
                    blockSubmitter, repository, statistics, settings, minerStatistics);
                try {
                    if (versionRolling) {
                        await configured.handleMessage(JSON.stringify({ id: 1, method: 'mining.configure',
                            params: [['version-rolling'], { 'version-rolling.mask': '1fffe000',
                                'version-rolling.min-bit-count': 2 }] }));
                        expect(JSON.parse(configuredSocket.write.mock.calls.at(-1)[0]).result)
                            .toEqual({ 'version-rolling': true, 'version-rolling.mask': '1fffe000' });
                    }
                    await configured.handleMessage(JSON.stringify({ id: 2, method: 'mining.subscribe', params: ['matrix/1'] }));
                    const subscription = JSON.parse(configuredSocket.write.mock.calls.at(-1)[0]);
                    const extraNonce1 = subscription.result[1];
                    expect(extraNonce1).toMatch(new RegExp(`^[0-9a-f]{${extraNonce1Bytes * 2}}$`));
                    expect(subscription.result[2]).toBe(extraNonce2Bytes);
                    expect(configured.extraNonceAndSessionId).toBe(extraNonce1);

                    configured.clientAuthorization = { address, worker: 'matrix' };
                    configured.stratumInitialized = true;
                    // This matrix exercises width handling rather than searching for share PoW.
                    configured.sessionDifficulty = 1e-100;
                    await configured.sendNewMiningJob(template);
                    const notification = JSON.parse(configuredSocket.write.mock.calls.at(-1)[0]);
                    const jobId = notification.params[0];
                    const job = jobs.getJobById(jobId);
                    expect(job.versionRollingMask).toBe(versionRolling ? 0x1fffe000 : 0);
                    const highBytes = 'f180a5007fff0181';
                    const extraNonce2 = versionRolling || extraNonce2Bytes === 1 ?
                        highBytes.slice(0, extraNonce2Bytes * 2) : `00${highBytes.slice(0, (extraNonce2Bytes - 1) * 2)}`;
                    const params = [`${address}.matrix`, jobId, extraNonce2.toUpperCase(),
                        template.block.timestamp.toString(16).padStart(8, '0'), 'fedcba98'];
                    if (versionRolling) params.push('00002000');
                    const request = { id: 3, method: 'mining.submit', params };
                    const parsed = plainToInstance(MiningSubmitMessage, request);
                    expect(await validate(parsed, { whitelist: true })).toHaveLength(0);
                    expect(parsed.extraNonce2).toBe(extraNonce2.toUpperCase());
                    if (extraNonce2Bytes === 8) {
                        expect(BigInt(`0x${parsed.extraNonce2}`)).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER));
                    }
                    await configured.handleMessage(JSON.stringify(request));
                    expect(JSON.parse(configuredSocket.write.mock.calls.at(-1)[0]))
                        .toEqual({ id: 3, error: null, result: true });
                    expect(configured.miningSubmissionHashes.size).toBe(1);
                    expect(configuredSocket.destroy).not.toHaveBeenCalled();

                    await configured.handleMessage(JSON.stringify({ ...request, id: 4,
                        params: [...params.slice(0, 2), `${extraNonce2}ff`, ...params.slice(3)] }));
                    expect(JSON.parse(configuredSocket.write.mock.calls.at(-1)[0]).error[0]).toBe(20);
                    expect(configured.miningSubmissionHashes.size).toBe(1);
                } finally {
                    await configured.destroy();
                }
            }
        });

    it('rejects extranonce2 submissions that do not match the configured width', async () => {
        createJob();
        const submission = submit();
        submission.extraNonce2 = 'aabb';
        expect(await client.handleMiningSubmission(submission)).toBe(false);
        expect(JSON.parse(socket.write.mock.calls.at(-1)[0]).error[1]).toContain('extranonce2');
        expect(repository.insert).not.toHaveBeenCalled();
    });

    it('serializes requests arriving together on one connection', async () => {
        const order = [];
        client.handleMessage = jest.fn(async message => {
            order.push(`start:${message}`);
            await new Promise(resolve => setImmediate(resolve));
            order.push(`end:${message}`);
        });
        socket.emit('data', Buffer.from('one\ntwo\n'));
        await client.drainPromise;
        expect(order).toEqual(['start:one', 'end:one', 'start:two', 'end:two']);
    });

    it('processes a subscription split across TCP chunks', async () => {
        client.stratumInitialized = false;
        client.clientAuthorization = undefined;
        socket.emit('data', Buffer.from('{"id":1,"method":"mining.subscribe","params":'));
        await new Promise(resolve => setImmediate(resolve));
        socket.emit('data', Buffer.from('[]}\n'));
        await new Promise(resolve => setImmediate(resolve));
        expect(socket.write).toHaveBeenCalledTimes(1);
        expect(JSON.parse(socket.write.mock.calls[0][0]).result[1]).toBe(client.extraNonceAndSessionId);
        expect(client.messages).toHaveLength(0);
        expect(client.drainPromise).toBeUndefined();
    });

    it('continues processing after empty input and consecutive fragmented requests', async () => {
        client.stratumInitialized = false;
        client.clientAuthorization = undefined;
        socket.emit('data', Buffer.from('\n\n'));
        for (const id of [1, 2]) {
            const request = `${JSON.stringify({ id, method: 'mining.subscribe', params: [] })}\n`;
            for (const character of request) socket.emit('data', Buffer.from(character));
            await new Promise(resolve => setImmediate(resolve));
        }
        expect(socket.write).toHaveBeenCalledTimes(2);
        expect(client.messages).toHaveLength(0);
        expect(client.drainPromise).toBeUndefined();
    });

    it('returns the same cleanup promise, flushing statistics exactly once', async () => {
        createJob();
        await client.handleMiningSubmission(submit());
        const first = client.destroy();
        expect(client.destroy()).toBe(first);
        await first;
        expect(statistics.update).toHaveBeenCalledTimes(1);
        expect(repository.delete).toHaveBeenCalledTimes(1);
    });

    it('waits for an in-flight share before flushing and deleting its session', async () => {
        let finishMessage: () => void;
        let startMessage: () => void;
        const started = new Promise<void>(resolve => { startMessage = resolve; });
        client.entity = {};
        client.statistics = { flush: jest.fn().mockResolvedValue(undefined) };
        client.handleMessage = jest.fn(() => new Promise<void>(resolve => {
            finishMessage = resolve;
            startMessage();
        }));
        socket.emit('data', Buffer.from('queued\n'));
        await started;
        let cleaned = false;
        const destroying = client.destroy().then(() => { cleaned = true; });
        await new Promise(resolve => setImmediate(resolve));
        expect(cleaned).toBe(false);
        finishMessage();
        await destroying;
        expect(client.statistics.flush).toHaveBeenCalledTimes(1);
        expect(repository.delete).toHaveBeenCalledTimes(1);
    });
});

describe('Stratum field validation', () => {
    const message = { id: 1, method: 'mining.submit', params: [address, '1', '12345678', '64b1f10f', 'abcdef01'] };
    it.each(['abc', '123456789', 'gggggggg'])('rejects malformed nonce %s', async nonce => {
        const value = plainToInstance(MiningSubmitMessage, { ...message, params: [...message.params.slice(0, 4), nonce] });
        expect((await validate(value)).length).toBeGreaterThan(0);
    });
    it.each(['aa', 'aabbccddeeff0011'])('accepts a hex extranonce2 up to eight bytes: %s', async extraNonce2 => {
        const value = plainToInstance(MiningSubmitMessage,
            { ...message, params: [...message.params.slice(0, 2), extraNonce2, ...message.params.slice(3)] });
        expect(await validate(value)).toHaveLength(0);
    });
    it.each(['a', 'aabbccddeeff001122'])('rejects extranonce2 outside one to eight whole bytes: %s', async extraNonce2 => {
        const value = plainToInstance(MiningSubmitMessage,
            { ...message, params: [...message.params.slice(0, 2), extraNonce2, ...message.params.slice(3)] });
        expect((await validate(value)).length).toBeGreaterThan(0);
    });
    it.each([0, -1, Infinity, NaN])('rejects invalid requested difficulty %s', async difficulty => {
        const value = plainToInstance(SuggestDifficulty, { id: 1, method: 'mining.suggest_difficulty', params: [difficulty] });
        expect((await validate(value)).length).toBeGreaterThan(0);
    });
});
