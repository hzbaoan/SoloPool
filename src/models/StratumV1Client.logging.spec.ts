import { ConfigService } from '@nestjs/config';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import * as bitcoinjs from 'bitcoinjs-lib';
import { miningFixture } from '../../test/helpers/mining-fixture';
import { DifficultyUtils } from '../utils/difficulty.utils';
import { configurePoolLogging, flushPoolLogs } from '../utils/pool-logger';
import { capturePoolLogWrites } from '../../test/helpers/logging';
import { MiningJob } from './MiningJob';
import { StratumV1Client } from './StratumV1Client';
import { StratumV1ClientStatistics } from './StratumV1ClientStatistics';
import { MiningSubmitMessage } from './stratum-messages/MiningSubmitMessage';

const address = 'tb1qumezefzdeqqwn5zfvgdrhxjzc5ylr39uhuxcz4';
class TestSocket extends EventEmitter {
    remoteAddress = '127.0.0.1';
    remotePort = 12345;
    destroyed = false;
    writableEnded = false;
    writableLength = 0;
    write = jest.fn((_message: string, callback?: (error?: Error) => void) => { callback?.(); return true; });
    destroy = jest.fn(() => { this.destroyed = true; });
}

describe('Stratum diagnostic correlation', () => {
    let client: any;
    let socket: TestSocket;
    let jobs: any;
    let template: any;
    let config: ConfigService;
    beforeEach(async () => {
        configurePoolLogging('info');
        jest.spyOn(console, 'log').mockImplementation();
        jest.spyOn(console, 'warn').mockImplementation();
        jest.spyOn(console, 'error').mockImplementation();
        capturePoolLogWrites();
        ({ jobs, template } = await miningFixture());
        socket = new TestSocket();
        config = new ConfigService({ NETWORK: 'testnet' });
        const repository = { insert: jest.fn(async entity => ({ ...entity })), delete: jest.fn(),
            heartbeat: jest.fn(), updateBestDifficulty: jest.fn() };
        const statistics = { insert: jest.fn(), update: jest.fn() };
        client = new StratumV1Client(socket as unknown as Socket, jobs, { submit: jest.fn() } as any,
            repository as any, statistics as any, config, { getStatistics: jest.fn(), updateBestDifficulty: jest.fn() } as any);
        client.extraNonceAndSessionId = '0102030405060708';
        client.clientAuthorization = { address, worker: 'rig-1' };
        client.clientSubscription = { userAgent: 'test-miner' };
        client.statistics = new StratumV1ClientStatistics(statistics as any);
        client.stratumInitialized = true;
        client.sessionStart = new Date();
    });
    afterEach(async () => {
        await client.destroy();
        jobs.onModuleDestroy();
        await flushPoolLogs();
        configurePoolLogging('info');
        jest.restoreAllMocks();
    });
    const logLines = () => (console.log as jest.Mock).mock.calls.map(([line]) => line as string);
    const warning = () => (console.warn as jest.Mock).mock.calls.find(([line]) => line.includes('share_rejected'))?.[0];
    function submission() {
        return Object.assign(new MiningSubmitMessage(), { id: 7, jobId: 'a', userId: `${address}.rig-1`,
            extraNonce2: '11223344', ntime: template.block.timestamp.toString(16), nonce: '12345678', versionMask: '00000000' });
    }
    function addJob(difficulty = 100) {
        jobs.addJob(new MiningJob(config, bitcoinjs.networks.testnet, 'a', address, template, client.connectionId, difficulty));
    }

    it('logs the actual notify job ID and template ID only after the socket write completes', async () => {
        configurePoolLogging('debug');
        template.blockData.trigger = 'zmq_hashblock';
        let complete: (error?: Error) => void;
        socket.write.mockImplementation((_message, callback) => { complete = callback; return true; });
        const pending = client.sendNewMiningJob(template);
        expect(logLines().some(line => line.includes(' job_sent '))).toBe(false);
        const notify = JSON.parse(socket.write.mock.calls[0][0]);
        complete();
        expect(await pending).toBe(true);
        await flushPoolLogs();
        expect(logLines().find(line => line.includes(' job_sent '))).toEqual(expect.stringContaining(
            `job_id="${notify.params[0]}" template_id="${template.blockData.id}" source="zmq_hashblock"`));
        expect(client.lastSentJobId).toBe(notify.params[0]);
    });

    it('does not report a failed job write as a sent job', async () => {
        socket.write.mockImplementation((_message, callback) => { callback(new Error('EPIPE')); return false; });
        expect(await client.sendNewMiningJob(template)).toBe(false);
        await flushPoolLogs();
        expect(logLines().some(line => line.includes(' job_sent '))).toBe(false);
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('job_send_failed'));
        expect(logLines().find(line => line.includes('miner_disconnected'))).toContain('reason="write_error"');
    });

    it('includes assigned/actual difficulty and the already computed hash on low difficulty errors', async () => {
        addJob();
        jest.spyOn(DifficultyUtils, 'calculateDifficulty').mockReturnValue({ submissionDifficulty: 1, hashValue: (1n << 256n) - 1n });
        expect(await client.handleMiningSubmission(submission())).toBe(false);
        await flushPoolLogs();
        expect(warning()).toContain('reason="low_difficulty"');
        expect(warning()).toContain('job_id="a"');
        expect(warning()).toContain(`template_id="${template.blockData.id}"`);
        expect(warning()).toContain('assigned_diff=100');
        expect(warning()).toContain('actual_diff=1');
        expect(warning()).toContain(`share_hash="${'f'.repeat(64)}"`);
        expect(JSON.parse(socket.write.mock.calls[0][0]).error.slice(0, 2)).toEqual([23, 'Difficulty too low']);
        expect(DifficultyUtils.calculateDifficulty).toHaveBeenCalledTimes(1);
    });

    it('links missing-job rejections to the last successfully sent job without hashing', async () => {
        await client.sendNewMiningJob(template);
        const hashing = jest.spyOn(DifficultyUtils, 'calculateDifficulty');
        const missing = Object.assign(submission(), { jobId: 'ffff' });
        expect(await client.handleMiningSubmission(missing)).toBe(false);
        await flushPoolLogs();
        expect(warning()).toContain('reason="stale_job"');
        expect(warning()).toContain('job_id="ffff"');
        expect(warning()).toContain(`last_job_id="${client.lastSentJobId}"`);
        expect(hashing).not.toHaveBeenCalled();
    });

    it('retains known job provenance for invalid extranonce submissions before hashing', async () => {
        addJob();
        template.blockData.trigger = 'p2p_fast';
        template.blockData.peer = 'node.example:8333';
        const hashing = jest.spyOn(DifficultyUtils, 'calculateDifficulty');
        expect(await client.handleMiningSubmission(Object.assign(submission(), { extraNonce2: 'ff' }))).toBe(false);
        await flushPoolLogs();
        expect(warning()).toContain('reason="invalid_extranonce2"');
        expect(warning()).toContain(`template_id="${template.blockData.id}"`);
        expect(warning()).toContain('source_peer="node.example:8333"');
        expect(warning()).toContain('expected_en2_bytes=4');
        expect(hashing).not.toHaveBeenCalled();
    });

    it('logs malformed submit fields without serializing arbitrary request objects or passwords', async () => {
        const params = ['worker', 'a', { password: 'NEVER_LOG_THIS' }, 'bad-time', 'bad-nonce'];
        await client.handleMessage(JSON.stringify({ id: 8, method: 'mining.submit', params }));
        await flushPoolLogs();
        expect(warning()).toContain('reason="invalid_parameters"');
        expect(warning()).toContain('invalid_fields=');
        expect(warning()).not.toContain('NEVER_LOG_THIS');
        expect(warning()).not.toContain('[object Object]');
    });

    it('emits successful share details only at debug level and summarizes disconnect once', async () => {
        addJob();
        jest.spyOn(DifficultyUtils, 'calculateDifficulty').mockReturnValue({ submissionDifficulty: 200, hashValue: (1n << 256n) - 1n });
        expect(await client.handleMiningSubmission(submission())).toBe(true);
        expect(logLines().some(line => line.includes('share_accepted'))).toBe(false);
        configurePoolLogging('debug');
        const next = Object.assign(submission(), { nonce: '12345679' });
        (DifficultyUtils.calculateDifficulty as jest.Mock).mockReturnValue({ submissionDifficulty: 300, hashValue: (1n << 256n) - 2n });
        expect(await client.handleMiningSubmission(next)).toBe(true);
        await flushPoolLogs();
        expect(logLines().find(line => line.includes('share_accepted'))).toContain('actual_diff=300');
        client.disconnect('idle_timeout');
        client.disconnect('server_shutdown');
        await flushPoolLogs();
        const closed = logLines().filter(line => line.includes('miner_disconnected'));
        expect(closed).toHaveLength(1);
        expect(closed[0]).toContain('reason="idle_timeout"');
        expect(closed[0]).toContain('shares=2 rejected=0 best_diff=300');
    });

    it('keeps job correlation at info level without building or emitting per-miner job logs', async () => {
        const context = jest.spyOn(client, 'logContext');
        expect(await client.sendNewMiningJob(template)).toBe(true);
        expect(context).not.toHaveBeenCalled();
        expect(client.lastSentJobId).toBe(JSON.parse(socket.write.mock.calls[0][0]).params[0]);
        await flushPoolLogs();
        expect(logLines().some(line => line.includes(' job_sent '))).toBe(false);
    });

    it.each(['info', 'debug'])('logs difficulty changes only at debug while applying the same protocol update (%s)', async level => {
        configurePoolLogging(level);
        const previous = client.sessionDifficulty;
        client.pendingDifficulty = previous / 2;
        const context = jest.spyOn(client, 'logContext');
        expect(await client.sendNewMiningJob(template)).toBe(true);
        const messages = socket.write.mock.calls.map(([message]) => JSON.parse(message));
        expect(messages.map(message => message.method)).toEqual(['mining.set_difficulty', 'mining.notify']);
        expect(messages[0].params).toEqual([previous / 2]);
        expect(client.sessionDifficulty).toBe(previous / 2);
        expect(client.pendingDifficulty).toBeUndefined();
        expect(jobs.getJobById(messages[1].params[0]).difficulty).toBe(previous / 2);
        if (level === 'info') expect(context).not.toHaveBeenCalled();
        await flushPoolLogs();
        const changes = logLines().filter(line => line.includes(' difficulty_changed '));
        expect(changes).toHaveLength(level === 'debug' ? 1 : 0);
        if (changes.length) expect(changes[0]).toContain('DEBUG [stratum] difficulty_changed');
    });

    it('rate limits rejection logs while preserving every original Stratum error response', async () => {
        for (let i = 0; i < 100; i++) expect(await client.handleMiningSubmission(submission())).toBe(false);
        await flushPoolLogs();
        expect(socket.write).toHaveBeenCalledTimes(100);
        expect(socket.write.mock.calls.every(([message]) => JSON.parse(message).error[0] === 21)).toBe(true);
        expect((console.warn as jest.Mock).mock.calls.filter(([line]) => line.includes('share_rejected'))).toHaveLength(1);
        expect(client.rejectedShares).toBe(100);
    });
});
