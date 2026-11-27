import { ConfigService } from '@nestjs/config';
import * as bitcoin from 'bitcoinjs-lib';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Subject } from 'rxjs';
import { BitcoinBlockSubmitService, type BlockSubmission } from './bitcoin-block-submit.service';

async function until(predicate: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 3000;
    while (!await predicate()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for block queue');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

describe('durable block submission', () => {
    let directory: string;
    let templates: Subject<any>;
    let rpc: any;
    let blocks: any;
    let statistics: any;
    let queue: BitcoinBlockSubmitService;
    let sequence = 0;
    let queues: BitcoinBlockSubmitService[];

    function candidate(): BlockSubmission {
        const tx = new bitcoin.Transaction();
        tx.addInput(Buffer.alloc(32), 0xffffffff, 0xffffffff, Buffer.from('0101', 'hex'));
        tx.addOutput(Buffer.from(`0014${'07'.repeat(20)}`, 'hex'), BigInt(5000000000));
        const block = new bitcoin.Block();
        block.version = 0x20000000;
        block.prevHash = Buffer.alloc(32, ++sequence);
        block.transactions = [tx];
        block.merkleRoot = bitcoin.Block.calculateMerkleRoot(block.transactions);
        block.timestamp = Math.floor(Date.now() / 1000);
        block.bits = 0x207fffff;
        block.nonce = 0;
        while (!block.checkProofOfWork()) block.nonce++;
        return { blockData: block.toHex(), height: 102, minerAddress: 'regtest-payout', worker: 'rig', sessionId: '01020304' };
    }

    async function create(delay = 10): Promise<BitcoinBlockSubmitService> {
        const config = new ConfigService({ BLOCK_SUBMIT_DATA_DIR: directory, BLOCK_SUBMIT_RETRY_DELAY_MS: delay,
            BLOCK_SUBMIT_SHUTDOWN_TIMEOUT_MS: 50 });
        const service = new BitcoinBlockSubmitService(config, rpc, blocks, statistics);
        queues.push(service);
        await service.onModuleInit();
        return service;
    }

    async function pendingFiles(): Promise<string[]> { return fs.readdir(join(directory, 'pending-blocks')); }

    beforeEach(async () => {
        directory = await fs.mkdtemp(join(tmpdir(), 'solo-submit-test-'));
        queues = [];
        templates = new Subject();
        rpc = { blockTemplate$: templates.asObservable(), SUBMIT_BLOCK: jest.fn().mockResolvedValue(null) };
        blocks = { save: jest.fn().mockResolvedValue(true) };
        statistics = { resetBestDifficultyAndShares: jest.fn().mockResolvedValue(undefined) };
        jest.spyOn(console, 'error').mockImplementation();
        queue = await create();
    });

    afterEach(async () => {
        for (const service of queues) await service.onModuleDestroy();
        templates.complete();
        jest.restoreAllMocks();
        await fs.rm(directory, { recursive: true, force: true });
    });

    it('records accepted metadata once and removes its durable pending record', async () => {
        const block = candidate();
        await queue.submit(block);
        await until(() => queue.pendingCount === 0);
        expect(rpc.SUBMIT_BLOCK).toHaveBeenCalledWith(block.blockData);
        expect(blocks.save).toHaveBeenCalledWith(block);
        expect(statistics.resetBestDifficultyAndShares).toHaveBeenCalledTimes(1);
        expect(await pendingFiles()).toEqual([]);
    });

    it('persists an unknown-parent candidate and retries on an authoritative template without miner resubmission', async () => {
        await queue.onModuleDestroy();
        queue = await create(60000);
        rpc.SUBMIT_BLOCK.mockResolvedValueOnce('prev-blk-not-found').mockResolvedValue(null);
        const block = candidate();
        await queue.submit(block);
        await until(async () => (await pendingFiles()).length === 1);
        const stored = JSON.parse(await fs.readFile(join(directory, 'pending-blocks', (await pendingFiles())[0]), 'utf8'));
        expect(stored.block).toEqual(block);
        expect(blocks.save).not.toHaveBeenCalled();
        templates.next({ previousblockhash: '11'.repeat(32) });
        await until(() => queue.pendingCount === 0);
        expect(rpc.SUBMIT_BLOCK).toHaveBeenCalledTimes(2);
        expect(blocks.save).toHaveBeenCalledTimes(1);
        expect(await pendingFiles()).toEqual([]);
    });

    it('does not lose a chain update that arrives while submitblock is still in flight', async () => {
        await queue.onModuleDestroy();
        queue = await create(60000);
        let release: (result: string) => void;
        rpc.SUBMIT_BLOCK.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
            .mockResolvedValue(null);
        await queue.submit(candidate());
        await until(() => !!release);
        templates.next({ previousblockhash: '22'.repeat(32) });
        release('prev-blk-not-found');
        await until(() => queue.pendingCount === 0);
        expect(rpc.SUBMIT_BLOCK).toHaveBeenCalledTimes(2);
    });

    it.each(['inconclusive', 'duplicate-inconclusive'])('retains %s and retries in the background', async result => {
        rpc.SUBMIT_BLOCK.mockResolvedValueOnce(result).mockResolvedValue(null);
        await queue.submit(candidate());
        await until(() => queue.pendingCount === 0);
        expect(rpc.SUBMIT_BLOCK).toHaveBeenCalledTimes(2);
        expect(blocks.save).toHaveBeenCalledTimes(1);
        expect(await fs.readdir(join(directory, 'failed-blocks'))).toEqual([]);
    });

    it('recovers from an RPC timeout whose accepted result is subsequently reported as duplicate', async () => {
        rpc.SUBMIT_BLOCK.mockRejectedValueOnce(new Error('Bitcoin RPC request timed out')).mockResolvedValue('duplicate');
        await queue.submit(candidate());
        await until(() => queue.pendingCount === 0);
        expect(rpc.SUBMIT_BLOCK).toHaveBeenCalledTimes(2);
        expect(blocks.save).toHaveBeenCalledTimes(1);
        expect(statistics.resetBestDifficultyAndShares).toHaveBeenCalledTimes(1);
    });

    it('archives final consensus rejection without marking the block accepted', async () => {
        rpc.SUBMIT_BLOCK.mockResolvedValue('bad-txnmrklroot');
        const block = candidate();
        await queue.submit(block);
        await until(() => queue.pendingCount === 0);
        const files = await fs.readdir(join(directory, 'failed-blocks'));
        expect(files).toHaveLength(1);
        expect(JSON.parse(await fs.readFile(join(directory, 'failed-blocks', files[0]), 'utf8')))
            .toMatchObject({ block, rejection: 'bad-txnmrklroot' });
        expect(blocks.save).not.toHaveBeenCalled();
    });

    it('deduplicates pending and completed candidates by the actual block hash', async () => {
        rpc.SUBMIT_BLOCK.mockResolvedValueOnce('prev-blk-not-found').mockResolvedValue(null);
        const block = candidate();
        await queue.submit(block);
        await queue.submit({ ...block });
        await until(() => queue.pendingCount === 0);
        await queue.submit(block);
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(rpc.SUBMIT_BLOCK).toHaveBeenCalledTimes(2);
        expect(blocks.save).toHaveBeenCalledTimes(1);
    });

    it('continues with other candidates while one is waiting for its parent', async () => {
        await queue.onModuleDestroy();
        queue = await create(60000);
        const first = candidate(), second = candidate();
        rpc.SUBMIT_BLOCK.mockImplementation(async hex => hex === first.blockData ? 'prev-blk-not-found' : null);
        await queue.submit(first);
        await queue.submit(second);
        await until(() => blocks.save.mock.calls.length === 1 && queue.pendingCount === 1);
        expect(blocks.save).toHaveBeenCalledWith(second);
        expect(queue.pendingCount).toBe(1);
    });

    it('fairly submits later candidates when templates repeatedly wake an in-flight missing parent', async () => {
        const first = candidate(), second = candidate();
        let wakes = 0;
        rpc.SUBMIT_BLOCK.mockImplementation(async hex => {
            if (hex === first.blockData && wakes++ < 3) {
                templates.next({ previousblockhash: '33'.repeat(32) });
                return 'prev-blk-not-found';
            }
            return null;
        });
        await Promise.all([queue.submit(first), queue.submit(second)]);
        await until(() => queue.pendingCount === 0);
        expect(rpc.SUBMIT_BLOCK.mock.calls[1][0]).toBe(second.blockData);
    });

    it.each([
        { accepted: true, resetRequired: false, rejection: 'bad-txnmrklroot' },
        { accepted: false, resetRequired: true },
        { accepted: false, resetRequired: false, rejection: '' },
    ])('quarantines impossible persisted state %j', async state => {
        await queue.onModuleDestroy();
        const block = candidate();
        const hash = bitcoin.Block.fromHex(block.blockData).getId();
        await fs.writeFile(join(directory, 'pending-blocks', `${hash}.json`), JSON.stringify({ version: 1, hash, block, ...state }));
        queue = await create();
        expect(queue.pendingCount).toBe(0);
        expect(await pendingFiles()).toEqual([]);
        expect(await fs.readdir(join(directory, 'failed-blocks'))).toEqual([`corrupt-${hash}.json`]);
        expect(rpc.SUBMIT_BLOCK).not.toHaveBeenCalled();
        expect(blocks.save).not.toHaveBeenCalled();
    });

    it('recovers pending metadata after shutdown and a new service instance', async () => {
        await queue.onModuleDestroy();
        queue = await create(60000);
        rpc.SUBMIT_BLOCK.mockResolvedValue('prev-blk-not-found');
        const block = candidate();
        await queue.submit(block);
        await until(async () => (await pendingFiles()).length === 1);
        await queue.onModuleDestroy();
        rpc.SUBMIT_BLOCK.mockResolvedValue(null);
        queue = await create();
        await until(() => queue.pendingCount === 0);
        expect(blocks.save).toHaveBeenCalledWith(block);
        expect(await pendingFiles()).toEqual([]);
    });

    it('persists memory-only queued work when shutdown starts before the worker runs', async () => {
        const block = candidate();
        const submitted = queue.submit(block);
        const stopping = queue.onModuleDestroy();
        expect(queue.onModuleDestroy()).toBe(stopping);
        await submitted;
        await stopping;
        expect(rpc.SUBMIT_BLOCK).not.toHaveBeenCalled();
        expect(await pendingFiles()).toHaveLength(1);
        await expect(queue.submit(candidate())).rejects.toThrow('not running');
    });

    it('recovers acceptance received during shutdown without repeating RPC', async () => {
        let release: (value: null) => void;
        rpc.SUBMIT_BLOCK.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        const block = candidate();
        await queue.submit(block);
        await until(() => !!release);
        const stopping = queue.onModuleDestroy();
        await until(async () => (await pendingFiles()).length === 1);
        release(null);
        await stopping;
        expect(blocks.save).not.toHaveBeenCalled();
        queue = await create();
        await until(() => queue.pendingCount === 0);
        expect(rpc.SUBMIT_BLOCK).toHaveBeenCalledTimes(1);
        expect(blocks.save).toHaveBeenCalledWith(block);
    });

    it('finishes a persisted statistics reset after restart without inserting or submitting again', async () => {
        await queue.onModuleDestroy();
        queue = await create(60000);
        statistics.resetBestDifficultyAndShares.mockRejectedValueOnce(new Error('SQLITE_BUSY'));
        await queue.submit(candidate());
        await until(async () => (await pendingFiles()).length === 1);
        await queue.onModuleDestroy();
        blocks.save.mockResolvedValue(false);
        queue = await create();
        await until(() => queue.pendingCount === 0);
        expect(rpc.SUBMIT_BLOCK).toHaveBeenCalledTimes(1);
        expect(statistics.resetBestDifficultyAndShares).toHaveBeenCalledTimes(2);
    });

    it('retries accepted-block recording without submitting the block to Core again', async () => {
        blocks.save.mockRejectedValueOnce(new Error('SQLITE_BUSY')).mockResolvedValue(true);
        await queue.submit(candidate());
        await until(() => queue.pendingCount === 0);
        expect(rpc.SUBMIT_BLOCK).toHaveBeenCalledTimes(1);
        expect(blocks.save).toHaveBeenCalledTimes(2);
        expect(statistics.resetBestDifficultyAndShares).toHaveBeenCalledTimes(1);
    });

    it('does not reset scores again when recovery finds an already recorded accepted block', async () => {
        rpc.SUBMIT_BLOCK.mockResolvedValue('duplicate');
        blocks.save.mockResolvedValue(false);
        await queue.submit(candidate());
        await until(() => queue.pendingCount === 0);
        expect(statistics.resetBestDifficultyAndShares).not.toHaveBeenCalled();
    });

    it('keeps ownership and retries if a pending-file rename fails', async () => {
        const rename = jest.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk temporarily unavailable'));
        rpc.SUBMIT_BLOCK.mockResolvedValueOnce('prev-blk-not-found').mockResolvedValue(null);
        await expect(queue.submit(candidate())).rejects.toThrow('disk temporarily unavailable');
        await until(() => queue.pendingCount === 0);
        expect(rename).toHaveBeenCalled();
        expect(rpc.SUBMIT_BLOCK).toHaveBeenCalledTimes(2);
        expect(blocks.save).toHaveBeenCalledTimes(1);
    });

    it('acknowledges a candidate only after its bytes are durable even while RPC is held', async () => {
        let releaseRpc: (result: null) => void;
        rpc.SUBMIT_BLOCK.mockImplementationOnce(() => new Promise(resolve => { releaseRpc = resolve; }));
        const block = candidate();
        await queue.submit(block);
        await until(() => !!releaseRpc);
        const stored = JSON.parse(await fs.readFile(join(directory, 'pending-blocks', `${bitcoin.Block.fromHex(block.blockData).getId()}.json`), 'utf8'));
        expect(stored.block).toEqual(block);
        expect(blocks.save).not.toHaveBeenCalled();
        releaseRpc(null);
        await until(() => queue.pendingCount === 0);
    });

    it('holds every concurrent acknowledgement until the shared candidate is durable and owns an immutable metadata copy', async () => {
        const rename = fs.rename.bind(fs);
        let releaseDisk: () => void;
        let releaseRpc: (result: null) => void;
        jest.spyOn(fs, 'rename').mockImplementationOnce(async (source, target) => {
            await new Promise<void>(resolve => { releaseDisk = resolve; });
            await rename(source, target);
        });
        rpc.SUBMIT_BLOCK.mockImplementationOnce(() => new Promise(resolve => { releaseRpc = resolve; }));
        const block = candidate();
        const original = { ...block };
        let acknowledgements = 0;
        const first = queue.submit(block).then(() => { acknowledgements++; });
        const second = queue.submit({ ...block }).then(() => { acknowledgements++; });
        // A caller may reuse its request object immediately after handing it off.
        block.worker = 'changed-after-submit';
        block.height++;
        await until(() => !!releaseDisk && !!releaseRpc);
        expect(acknowledgements).toBe(0);
        expect((await pendingFiles()).filter(name => name.endsWith('.json'))).toEqual([]);
        releaseDisk();
        await Promise.all([first, second]);
        expect(acknowledgements).toBe(2);
        const file = `${bitcoin.Block.fromHex(original.blockData).getId()}.json`;
        expect(JSON.parse(await fs.readFile(join(directory, 'pending-blocks', file), 'utf8')).block).toEqual(original);
        releaseRpc(null);
        await until(() => queue.pendingCount === 0);
        expect(rpc.SUBMIT_BLOCK).toHaveBeenCalledTimes(1);
        expect(blocks.save).toHaveBeenCalledWith(original);
    });

    it('retries a failed pending-file deletion without resubmitting or resetting statistics twice', async () => {
        const block = candidate();
        const file = join(directory, 'pending-blocks', `${bitcoin.Block.fromHex(block.blockData).getId()}.json`);
        const unlink = fs.unlink.bind(fs);
        let denied = false;
        jest.spyOn(fs, 'unlink').mockImplementation(async target => {
            if (target === file && !denied) {
                denied = true;
                throw Object.assign(new Error('pending file is temporarily locked'), { code: 'EACCES' });
            }
            await unlink(target);
        });
        // Model the real database's idempotent insert on recovery.
        blocks.save.mockResolvedValueOnce(true).mockResolvedValue(false);
        await queue.submit(block);
        await until(() => queue.pendingCount === 0);
        expect(denied).toBe(true);
        expect(rpc.SUBMIT_BLOCK).toHaveBeenCalledTimes(1);
        expect(blocks.save).toHaveBeenCalledTimes(2);
        expect(statistics.resetBestDifficultyAndShares).toHaveBeenCalledTimes(1);
        expect(await pendingFiles()).toEqual([]);
    });

    it('bounds shutdown with an unresponsive RPC and recovers its durable ownership after transport failure', async () => {
        let failRpc: (error: Error) => void;
        rpc.SUBMIT_BLOCK.mockImplementationOnce(() => new Promise((_resolve, reject) => { failRpc = reject; }));
        const block = candidate();
        await queue.submit(block);
        await until(() => !!failRpc);
        const started = Date.now();
        await queue.onModuleDestroy();
        expect(Date.now() - started).toBeLessThan(1000);
        expect(queue.pendingCount).toBe(1);
        expect(await queue.readiness()).toMatchObject({ ready: false });
        const file = `${bitcoin.Block.fromHex(block.blockData).getId()}.json`;
        expect(JSON.parse(await fs.readFile(join(directory, 'pending-blocks', file), 'utf8')))
            .toMatchObject({ accepted: false, block });
        await expect(queue.submit(candidate())).rejects.toThrow('not running');
        // End the old transport before creating the new service, matching a process exit.
        failRpc(new Error('Core connection was lost during shutdown'));
        await (queue as any).worker;
        queue = await create();
        await until(() => queue.pendingCount === 0);
        expect(rpc.SUBMIT_BLOCK).toHaveBeenCalledTimes(2);
        expect(blocks.save).toHaveBeenCalledTimes(1);
        expect(await pendingFiles()).toEqual([]);
    });

    it.each([
        { result: 'prev-blk-not-found', ready: true },
        { result: 'inconclusive', ready: false },
        { result: 'duplicate-inconclusive', ready: false },
    ])('reports readiness while Core returns $result, then recovers after acceptance', async ({ result, ready }) => {
        await queue.onModuleDestroy();
        queue = await create(60000);
        rpc.SUBMIT_BLOCK.mockResolvedValue(result);
        await queue.submit(candidate());
        await until(async () => {
            const files = (await pendingFiles()).filter(name => name.endsWith('.json'));
            return files.length === 1 && JSON.parse(await fs.readFile(join(directory, 'pending-blocks', files[0]), 'utf8')).lastError === result;
        });
        expect((await queue.readiness()).ready).toBe(ready);
        await queue.onModuleDestroy();
        rpc.SUBMIT_BLOCK.mockResolvedValue(null);
        queue = await create();
        await until(() => queue.pendingCount === 0);
        expect(await queue.readiness()).toEqual({ ready: true });
        expect(blocks.save).toHaveBeenCalledTimes(1);
    });

    it('rejects malformed block metadata before enqueuing or RPC', async () => {
        await expect(queue.submit({ ...candidate(), blockData: '00' })).rejects.toThrow();
        await expect(queue.submit({ ...candidate(), height: NaN })).rejects.toThrow();
        expect(queue.pendingCount).toBe(0);
        expect(rpc.SUBMIT_BLOCK).not.toHaveBeenCalled();
    });

    it('reports unwritable submission storage without disguising it as healthy mining', async () => {
        const pending = join(directory, 'pending-blocks');
        const moved = join(directory, 'pending-backup');
        expect((await queue.readiness()).ready).toBe(true);
        await fs.rename(pending, moved);
        await fs.writeFile(pending, 'not a directory');
        try { expect(await queue.readiness()).toMatchObject({ ready: false }); }
        finally { await fs.unlink(pending); await fs.rename(moved, pending); }
        expect((await queue.readiness()).ready).toBe(true);
    });
});
