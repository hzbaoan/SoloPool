import { ConfigService } from '@nestjs/config';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { miningFixture } from '../../test/helpers/mining-fixture';
import { DifficultyUtils } from '../utils/difficulty.utils';
import { StratumV1Client } from './StratumV1Client';
import { MiningSubmitMessage } from './stratum-messages/MiningSubmitMessage';

const address = 'tb1qumezefzdeqqwn5zfvgdrhxjzc5ylr39uhuxcz4';
const start = Date.UTC(2026, 10, 26, 0, 0, 0);

class VarDiffSocket extends EventEmitter {
    destroyed = false;
    writableEnded = false;
    writableLength = 0;
    write = jest.fn((_message: string, callback?: (error?: Error) => void) => {
        callback?.();
        return true;
    });
    destroy = jest.fn(() => { this.destroyed = true; });
    pause = jest.fn();
    resume = jest.fn();

    messages() {
        return this.write.mock.calls.map(([message]) => JSON.parse(message));
    }
}

describe('Stratum client automatic VarDiff delivery', () => {
    let jobs: Awaited<ReturnType<typeof miningFixture>>['jobs'];
    let template: Awaited<ReturnType<typeof miningFixture>>['template'];
    let clients: any[];
    let nextHash: bigint;
    let publicTemplateId: number;

    beforeEach(async () => {
        jest.useFakeTimers({ now: start });
        ({ jobs, template } = await miningFixture());
        clients = [];
        nextHash = 1n << 255n;
        publicTemplateId = 0;
    });

    afterEach(async () => {
        for (const client of clients) await client.destroy();
        jobs.onModuleDestroy();
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    async function connect(overrides: Record<string, unknown> = {}, userAgent = 'test-miner', suggested?: number) {
        const config = new ConfigService({
            NETWORK: 'testnet', EXTRANONCE1_BYTES: 4, EXTRANONCE2_BYTES: 4,
            DIFFICULTY_MIN: 1, DIFFICULTY_MAX: 1e9, DIFFICULTY_DEFAULT: 100,
            DIFFICULTY_TARGET_SHARES_PER_MINUTE: 6, DIFFICULTY_RETARGET_INTERVAL_SECONDS: 30,
            DIFFICULTY_RETARGET_SHARE_BURST: 8, DIFFICULTY_VARIANCE_PERCENT: 30,
            DIFFICULTY_RETARGET_SMOOTHING: 0.25,
            DIFFICULTY_MAX_STEP_UP: 2, DIFFICULTY_MAX_STEP_UP_BURST: 32,
            DIFFICULTY_MAX_STEP_DOWN: 0.5,
            ...overrides,
        });
        const socket = new VarDiffSocket();
        const repository = {
            insert: jest.fn(async entity => ({ ...entity })), delete: jest.fn(),
            heartbeat: jest.fn(), updateBestDifficulty: jest.fn(),
        };
        const statistics = { insert: jest.fn(), update: jest.fn() };
        const minerStatistics = {
            getStatistics: jest.fn().mockResolvedValue({ bestDifficulty: 0 }),
            updateBestDifficulty: jest.fn(),
        };
        const submitter = { submit: jest.fn() };
        const client: any = new StratumV1Client(socket as unknown as Socket, jobs,
            submitter as any, repository as any, statistics as any, config, minerStatistics as any);
        clients.push(client);
        if (suggested !== undefined) {
            await client.handleMessage(JSON.stringify({ id: 1, method: 'mining.suggest_difficulty', params: [suggested] }));
        }
        await client.handleMessage(JSON.stringify({ id: 2, method: 'mining.subscribe', params: [userAgent] }));
        // Exercise the real subscription, init timer and delivery queue with a fixed
        // authorized identity; address validation has its own integration coverage.
        client.clientAuthorization = { address, worker: 'vardiff' };
        await client.initStratum();
        await client.jobWrites;
        return { client, socket, repository, statistics, submitter };
    }

    function latestJob(socket: VarDiffSocket) {
        const notification = socket.messages().filter(message => message.method === 'mining.notify').at(-1);
        return jobs.getJobById(notification.params[0]);
    }

    async function advance(milliseconds: number) {
        await jest.advanceTimersByTimeAsync(milliseconds);
        await Promise.all(clients.map(client => client.jobWrites));
    }

    async function publishTemplate(source: 'GBT' | 'P2P_FAST' = 'GBT') {
        (jobs as any).publish({ ...template, blockData: { ...template.blockData,
            id: `public-${++publicTemplateId}`, clearJobs: false, source } });
        await Promise.resolve();
        await Promise.all(clients.map(client => client.jobWrites));
    }

    function hashAtDifficulty(difficulty: number) {
        return jest.spyOn(DifficultyUtils, 'calculateDifficulty').mockImplementation(() => ({
            submissionDifficulty: difficulty, hashValue: nextHash++,
        }));
    }

    async function share(client: any, jobId: string, nonce = 1) {
        return client.handleMiningSubmission(Object.assign(new MiningSubmitMessage(), {
            id: nonce, userId: `${address}.vardiff`, jobId, extraNonce2: '11223344',
            ntime: template.block.timestamp.toString(16), nonce: nonce.toString(16).padStart(8, '0'),
            versionMask: '00000000',
        }));
    }

    it('announces the configured initial difficulty before the first job', async () => {
        const { socket } = await connect({ DIFFICULTY_DEFAULT: '320' });
        const messages = socket.messages();
        const difficultyIndex = messages.findIndex(message => message.method === 'mining.set_difficulty');
        const notifyIndex = messages.findIndex(message => message.method === 'mining.notify');
        expect(messages[difficultyIndex].params).toEqual([320]);
        expect(difficultyIndex).toBeLessThan(notifyIndex);
        expect(latestJob(socket).difficulty).toBe(320);
    });

    it.each(['GBT', 'P2P_FAST'] as const)('holds one silent-miner reduction until a public %s template and restarts its window on application', async source => {
        const { client, socket, repository } = await connect();
        const originalJob = latestJob(socket);
        socket.write.mockClear();
        await advance(29999);
        expect(socket.messages()).toEqual([]);
        await advance(1);
        expect(socket.messages()).toEqual([]);
        expect(client.pendingDifficulty).toBe(50);
        expect(client.sessionDifficulty).toBe(100);
        await advance(60000);
        expect(client.pendingDifficulty).toBe(50);
        expect(socket.messages()).toEqual([]);
        await publishTemplate(source);
        const messages = socket.messages();
        expect(messages.map(message => message.method)).toEqual(['mining.set_difficulty', 'mining.notify']);
        expect(messages[0].params).toEqual([50]);
        expect(messages[1].params[8]).toBe(false);
        expect(latestJob(socket).difficulty).toBe(50);
        expect(jobs.getJobTemplateById(latestJob(socket).jobTemplateId).blockData.source).toBe(source);
        expect(jobs.getJobById(originalJob.jobId).difficulty).toBe(100);
        expect(repository.insert).not.toHaveBeenCalled();
        await advance(29999);
        expect(socket.messages()).toHaveLength(2);
        await advance(1);
        expect(socket.messages()).toHaveLength(2);
        expect(client.pendingDifficulty).toBe(25);
        await publishTemplate(source);
        expect(socket.messages().filter(message => message.method === 'mining.set_difficulty')
            .map(message => message.params[0])).toEqual([50, 25]);
    });

    it.each(['GBT', 'P2P_FAST'] as const)('decides a bounded burst increase early and applies it only to the next public %s template', async source => {
        const { client, socket } = await connect({
            DIFFICULTY_RETARGET_INTERVAL_SECONDS: 4, DIFFICULTY_MAX_STEP_UP_BURST: 4,
        });
        const oldJob = latestJob(socket);
        hashAtDifficulty(100);
        for (let nonce = 1; nonce <= 8; nonce++) expect(await share(client, oldJob.jobId, nonce)).toBe(true);
        socket.write.mockClear();
        await advance(999);
        expect(socket.messages()).toEqual([]);
        await advance(1);
        expect(socket.messages()).toEqual([]);
        expect(client.pendingDifficulty).toBe(400);
        expect(client.sessionDifficulty).toBe(100);
        await publishTemplate(source);
        const messages = socket.messages();
        expect(messages.map(message => message.method)).toEqual(['mining.set_difficulty', 'mining.notify']);
        expect(messages[0].params).toEqual([400]);
        expect(messages[1].params[8]).toBe(false);
        expect(latestJob(socket).difficulty).toBe(400);
        expect(jobs.getJobTemplateById(latestJob(socket).jobTemplateId).blockData.source).toBe(source);
    });

    it('uses production smoothing across real timer windows before increasing difficulty', async () => {
        const { client, socket } = await connect({ DIFFICULTY_RETARGET_SHARE_BURST: 1000 });
        const oldJob = latestJob(socket);
        hashAtDifficulty(100);
        for (let nonce = 1; nonce <= 6; nonce++) expect(await share(client, oldJob.jobId, nonce)).toBe(true);
        socket.write.mockClear();
        await advance(30000);
        expect(socket.messages()).toEqual([]);
        for (let nonce = 7; nonce <= 12; nonce++) expect(await share(client, oldJob.jobId, nonce)).toBe(true);
        await advance(30000);
        expect(socket.messages()).toEqual([]);
        expect(client.pendingDifficulty).toBeCloseTo(143.75, 10);
        await publishTemplate();
        const difficulty = socket.messages().find(message => message.method === 'mining.set_difficulty');
        expect(difficulty.params[0]).toBeCloseTo(143.75, 10);
        expect(latestJob(socket).difficulty).toBeCloseTo(143.75, 10);
    });

    it('keeps a connection-local retarget from changing another connection or the shared template', async () => {
        template.blockData.clearJobs = false;
        const first = await connect({ DIFFICULTY_RETARGET_INTERVAL_SECONDS: 4 });
        const second = await connect({ DIFFICULTY_RETARGET_INTERVAL_SECONDS: 4, DIFFICULTY_MIN: 100 });
        const secondJob = latestJob(second.socket);
        const snapshot = JSON.stringify(template, (_key, value) => typeof value === 'bigint' ? value.toString() : value);
        first.socket.write.mockClear();
        second.socket.write.mockClear();
        await advance(4000);
        expect(first.socket.messages()).toEqual([]);
        expect(second.socket.messages()).toEqual([]);
        await publishTemplate();
        expect(first.socket.messages().map(message => message.method))
            .toEqual(['mining.set_difficulty', 'mining.notify']);
        expect(first.socket.messages()[1].params[8]).toBe(false);
        expect(second.socket.messages().map(message => message.method)).toEqual(['mining.notify']);
        expect(second.client.sessionDifficulty).toBe(100);
        expect(jobs.getJobById(secondJob.jobId).difficulty).toBe(100);
        expect(JSON.stringify(template, (_key, value) => typeof value === 'bigint' ? value.toString() : value)).toBe(snapshot);
        expect(template.blockData.clearJobs).toBe(false);
    });

    it.each(['GBT', 'P2P_FAST'] as const)('still validates and credits an old job at its assigned difficulty after a public %s increase', async source => {
        const { client, socket, submitter } = await connect({
            DIFFICULTY_RETARGET_INTERVAL_SECONDS: 4, DIFFICULTY_MAX_STEP_UP_BURST: 4,
        });
        const oldJob = latestJob(socket);
        const hashing = hashAtDifficulty(100);
        for (let nonce = 1; nonce <= 8; nonce++) expect(await share(client, oldJob.jobId, nonce)).toBe(true);
        await advance(1000);
        expect(client.pendingDifficulty).toBe(400);
        await publishTemplate(source);
        const newJob = latestJob(socket);
        expect(newJob.difficulty).toBe(400);
        hashing.mockImplementation(() => ({ submissionDifficulty: 150, hashValue: nextHash++ }));
        const accounting = jest.spyOn(client.statistics, 'addShares');
        expect(await share(client, oldJob.jobId, 9)).toBe(true);
        expect(accounting).toHaveBeenLastCalledWith(client.entity, 100);
        expect(await share(client, newJob.jobId, 10)).toBe(false);
        expect(socket.messages().at(-1).error[0]).toBe(23);
        expect(accounting).toHaveBeenCalledTimes(1);
        expect(submitter.submit).not.toHaveBeenCalled();
    });

    it.each([{ requested: 0.001, expected: 1 }, { requested: 1e10, expected: 1e9 }])(
        'clamps a pre-initialization miner suggestion of $requested to $expected', async ({ requested, expected }) => {
            const { client, socket } = await connect({}, 'test-miner', requested);
            const difficulties = socket.messages().filter(message => message.method === 'mining.set_difficulty');
            expect(difficulties.map(message => message.params[0])).toEqual([expected]);
            expect(latestJob(socket).difficulty).toBe(expected);
            await client.handleMessage(JSON.stringify({ id: 3, method: 'mining.suggest_difficulty', params: [50] }));
            expect(client.sessionDifficulty).toBe(expected);
            expect(socket.messages().filter(message => message.method === 'mining.set_difficulty')).toHaveLength(1);
        });

    it('uses the cpuminer starting target unless the miner already supplied a valid suggestion', async () => {
        const automatic = await connect({ DIFFICULTY_MIN: 0.01 }, 'cpuminer/2.5.1');
        const suggested = await connect({ DIFFICULTY_MIN: 0.01 }, 'cpuminer/2.5.1', 20);
        expect(latestJob(automatic.socket).difficulty).toBe(0.1);
        expect(latestJob(suggested.socket).difficulty).toBe(20);
        expect(automatic.socket.messages().find(message => message.method === 'mining.set_difficulty').params)
            .toEqual([0.1]);
        expect(suggested.socket.messages().filter(message => message.method === 'mining.set_difficulty')
            .map(message => message.params[0])).toEqual([20]);
    });
});
