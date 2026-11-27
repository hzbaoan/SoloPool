import { NodeSqlite } from '../node-sqlite';
import { BlocksService } from './blocks.service';
import * as bitcoin from 'bitcoinjs-lib';
import { Subject } from 'rxjs';
import { DataSource } from 'typeorm';
import { BlocksEntity } from './blocks.entity';

function blockHex() {
    const tx = new bitcoin.Transaction();
    tx.addInput(Buffer.alloc(32), 0xffffffff, 0xffffffff, Buffer.from('0101', 'hex'));
    tx.addOutput(Buffer.from(`0014${'07'.repeat(20)}`, 'hex'), BigInt(312500000));
    const block = new bitcoin.Block();
    block.transactions = [tx]; block.prevHash = Buffer.alloc(32); block.timestamp = 1; block.bits = 0x207fffff;
    block.merkleRoot = bitcoin.Block.calculateMerkleRoot(block.transactions);
    return block.toHex();
}

describe('accepted block persistence', () => {
    it('returns only the newest 100 records from a larger real SQLite history', async () => {
        const database = await new DataSource({
            type: 'better-sqlite3', driver: NodeSqlite, database: ':memory:', synchronize: true, entities: [BlocksEntity],
        }).initialize();
        try {
            const repository = database.getRepository(BlocksEntity);
            await repository.insert(Array.from({ length: 123 }, (_, index) => ({
                height: index + 1, minerAddress: 'regression-fixture', worker: 'worker', sessionId: 'session',
                blockData: blockHex(), hash: index.toString(16).padStart(64, '0'),
            })));
            const records = await new BlocksService(repository).getFoundBlocks();
            expect(records).toHaveLength(100);
            expect(records[0].height).toBe(123);
            expect(records[99].height).toBe(24);
            expect(await repository.count()).toBe(123);
        } finally { await database.destroy(); }
    });
    it('bounds the public found-block history and returns newest heights first', async () => {
        const repository = { find: jest.fn().mockResolvedValue([]) };
        const service = new BlocksService(repository as any);
        expect(await service.getFoundBlocks()).toEqual([]);
        expect(repository.find).toHaveBeenCalledWith(expect.objectContaining({
            take: 100, order: { height: 'DESC', id: 'DESC' },
        }));
    });
    it('does not insert an already recorded block again during retry or recovery', async () => {
        const repository = { existsBy: jest.fn().mockResolvedValue(true), save: jest.fn() };
        const service = new BlocksService(repository as any);
        expect(await service.save({ blockData: 'abc' })).toBe(false);
        expect(repository.existsBy).toHaveBeenCalledWith({ blockData: 'abc' });
        expect(repository.save).not.toHaveBeenCalled();
    });

    it('reports a new accepted record only after its write succeeds', async () => {
        const repository = { existsBy: jest.fn().mockResolvedValue(false), save: jest.fn().mockResolvedValue({ id: 1 }) };
        const service = new BlocksService(repository as any);
        const blockData = blockHex();
        expect(await service.save({ blockData })).toBe(true);
        expect(repository.save).toHaveBeenCalledWith(expect.objectContaining({ blockData, status: 'accepted',
            confirmations: 0, rewardSatoshis: 312500000, hash: bitcoin.Block.fromHex(blockData).getId() }));
    });
    it('populates missing record metadata and follows maturity, reorg and chain restoration', async () => {
        const row = { id: 1, blockData: blockHex(), height: 1 };
        const repository = { find: jest.fn().mockResolvedValue([row]), findOne: jest.fn().mockResolvedValue(row),
            update: jest.fn(async (_id, update) => Object.assign(row, update)) };
        const templates = new Subject();
        let confirmations = 1;
        const service = new BlocksService(repository as any);
        service.monitor({ blockTemplate$: templates.asObservable(), getBlockStatus: async () => ({ confirmations }) } as any);
        try {
            for (const [depth, status] of [[1, 'active'], [100, 'mature'], [-1, 'orphaned'], [101, 'mature']] as const) {
                confirmations = depth;
                await service.refreshStatuses();
                expect(row).toMatchObject({ confirmations: depth, status, rewardSatoshis: 312500000 });
            }
        } finally { service.onModuleDestroy(); }
    });
});

describe('block status refresh work', () => {
    function fixture() {
        const row = { id: 1, height: 1, hash: '11'.repeat(32), rewardSatoshis: 312500000,
            confirmations: 1, status: 'active', blockData: blockHex() };
        const repository = {
            find: jest.fn(async () => {
                const { blockData, ...metadata } = row;
                return [metadata];
            }),
            findOne: jest.fn(async () => ({ blockData: row.blockData })),
            update: jest.fn(async (_id, update) => { Object.assign(row, update); }),
            existsBy: jest.fn().mockResolvedValue(false), save: jest.fn().mockResolvedValue({ id: 2 }),
        };
        const templates = new Subject<any>();
        const rpc = { blockTemplate$: templates.asObservable(), getBlockStatus: jest.fn().mockResolvedValue({ confirmations: 1 }) };
        const service = new BlocksService(repository as any);
        service.monitor(rpc as any);
        return { row, repository, templates, rpc, service };
    }

    it('checks a tip once despite repeated mempool templates and dashboard reads, then follows reorgs', async () => {
        const { repository, templates, rpc, service } = fixture();
        try {
            templates.next({ previousblockhash: 'tip-a' });
            await service.refreshStatuses();
            for (let i = 0; i < 20; i++) {
                templates.next({ previousblockhash: 'tip-a' });
                await service.getFoundBlocks();
            }
            expect(rpc.getBlockStatus).toHaveBeenCalledTimes(1);
            expect(repository.findOne).not.toHaveBeenCalled();
            expect(repository.find.mock.calls.filter(([options]: any[]) => !options?.take)).toHaveLength(1);
            expect(repository.find).toHaveBeenCalledWith({
                select: { id: true, hash: true, confirmations: true, status: true, rewardSatoshis: true },
            });
            for (const [tip, confirmations] of [['tip-b', -1], ['tip-a', 101]] as const) {
                rpc.getBlockStatus.mockResolvedValue({ confirmations });
                templates.next({ previousblockhash: tip });
                await service.refreshStatuses();
            }
            expect(rpc.getBlockStatus).toHaveBeenCalledTimes(3);
            expect(repository.update).toHaveBeenLastCalledWith(1, expect.objectContaining({ status: 'mature', confirmations: 101 }));
        } finally { await service.onModuleDestroy(); }
    });

    it('coalesces concurrent readers and multiple tip changes into one follow-up scan', async () => {
        const { templates, rpc, service } = fixture();
        let finish: (value: { confirmations: number }) => void;
        let entered: () => void;
        const started = new Promise<void>(resolve => { entered = resolve; });
        rpc.getBlockStatus.mockImplementationOnce(() => {
            entered();
            return new Promise(resolve => { finish = resolve; });
        });
        try {
            templates.next({ previousblockhash: 'tip-a' });
            await started;
            const readers = Array.from({ length: 10 }, () => service.getFoundBlocks());
            templates.next({ previousblockhash: 'tip-b' });
            templates.next({ previousblockhash: 'tip-c' });
            finish({ confirmations: 1 });
            await Promise.all(readers);
            expect(rpc.getBlockStatus).toHaveBeenCalledTimes(2);
            await service.getFoundBlocks();
            expect(rpc.getBlockStatus).toHaveBeenCalledTimes(2);
        } finally { await service.onModuleDestroy(); }
    });

    it('retries a failed status scan even when the tip does not change', async () => {
        const { templates, rpc, service } = fixture();
        const logging = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        rpc.getBlockStatus.mockRejectedValueOnce(new Error('RPC unavailable'));
        try {
            templates.next({ previousblockhash: 'tip-a' });
            await expect(service.refreshStatuses()).rejects.toThrow('RPC unavailable');
            templates.next({ previousblockhash: 'tip-a' });
            await service.refreshStatuses();
            await service.getFoundBlocks();
            expect(rpc.getBlockStatus).toHaveBeenCalledTimes(2);
        } finally { logging.mockRestore(); await service.onModuleDestroy(); }
    });

    it('loads full block bytes only for missing metadata and parses them once', async () => {
        const database = await new DataSource({
            type: 'better-sqlite3', driver: NodeSqlite, database: ':memory:', synchronize: true, entities: [BlocksEntity],
        }).initialize();
        const service = new BlocksService(database.getRepository(BlocksEntity));
        const templates = new Subject<any>();
        try {
            const repository = database.getRepository(BlocksEntity);
            await repository.insert({ height: 1, minerAddress: 'metadata-pending', worker: 'worker', sessionId: 'session', blockData: blockHex() });
            const load = jest.spyOn(repository, 'findOne');
            const parse = jest.spyOn(bitcoin.Block, 'fromHex');
            service.monitor({ blockTemplate$: templates.asObservable(),
                getBlockStatus: async () => ({ confirmations: 100 }) } as any);
            await service.refreshStatuses();
            await service.refreshStatuses();
            expect(load).toHaveBeenCalledTimes(1);
            expect(load).toHaveBeenCalledWith(expect.objectContaining({ select: { blockData: true } }));
            expect(parse).toHaveBeenCalledTimes(1);
            expect(await repository.findOneByOrFail({ height: 1 })).toMatchObject({ rewardSatoshis: 312500000, status: 'mature' });
            load.mockRestore(); parse.mockRestore();
        } finally { await service.onModuleDestroy(); await database.destroy(); }
    });

    it.each([false, true])('retries a restored tip after a partial failure (tip restored during scan: %s)', async duringScan => {
        const { row, repository, templates, rpc, service } = fixture();
        const other = { ...row, id: 2, hash: '22'.repeat(32) };
        repository.find.mockImplementation(async () => [row, other]);
        repository.update.mockImplementation(async (id, update) => { Object.assign(id === 1 ? row : other, update); });
        const logging = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        let fail: (error: Error) => void;
        let entered: () => void;
        const reached = new Promise<void>(resolve => { entered = resolve; });
        try {
            templates.next({ previousblockhash: 'tip-a' });
            await service.refreshStatuses();
            rpc.getBlockStatus.mockImplementation(async hash => {
                if (hash === other.hash) {
                    entered();
                    return new Promise((_resolve, reject) => { fail = reject; });
                }
                return { confirmations: -1 };
            });
            templates.next({ previousblockhash: 'tip-b' });
            await reached;
            expect(row.status).toBe('orphaned');
            if (duringScan) templates.next({ previousblockhash: 'tip-a' });
            const failed = service.refreshStatuses();
            fail(new Error('RPC unavailable after partial update'));
            await expect(failed).rejects.toThrow('partial update');
            rpc.getBlockStatus.mockResolvedValue({ confirmations: 1 });
            if (!duringScan) templates.next({ previousblockhash: 'tip-a' });
            await service.getFoundBlocks();
            expect(row).toMatchObject({ status: 'active', confirmations: 1 });
            expect(other).toMatchObject({ status: 'active', confirmations: 1 });
            expect(rpc.getBlockStatus).toHaveBeenCalledTimes(6);
        } finally { logging.mockRestore(); await service.onModuleDestroy(); }
    });

    it('does not rewrite an unchanged unknown block on every explicit scan', async () => {
        const { row, repository, rpc, service } = fixture();
        Object.assign(row, { status: 'accepted', confirmations: 0 });
        rpc.getBlockStatus.mockRejectedValue(Object.assign(new Error('Not found'), { code: -5 }));
        try {
            await service.refreshStatuses();
            await service.refreshStatuses();
            expect(repository.update).not.toHaveBeenCalled();
        } finally { await service.onModuleDestroy(); }
    });

    it('invalidates a successful tip scan when a newly saved block needs refreshing', async () => {
        const { templates, rpc, service } = fixture();
        try {
            templates.next({ previousblockhash: 'tip-a' });
            await service.refreshStatuses();
            await service.save({ blockData: blockHex() });
            await service.getFoundBlocks();
            expect(rpc.getBlockStatus).toHaveBeenCalledTimes(3);
        } finally { await service.onModuleDestroy(); }
    });
});
