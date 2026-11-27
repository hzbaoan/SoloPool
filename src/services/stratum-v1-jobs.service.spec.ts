import { ConfigService } from '@nestjs/config';
import * as bitcoinjs from 'bitcoinjs-lib';
import { BehaviorSubject, Subject } from 'rxjs';
import { type BitcoinP2pHeaderAnnouncement, parseBitcoinP2pHeader } from './bitcoin-p2p-fast.service';
import { MiningJob } from '../models/MiningJob';
import { StratumV1JobsService } from './stratum-v1-jobs.service';
import { configurePoolLogging, flushPoolLogs } from '../utils/pool-logger';
import { capturePoolLogWrites } from '../../test/helpers/logging';

describe('Stratum jobs from authoritative templates and fast headers', () => {
    const emit = async (subject: Subject<any>, value: any) => {
        subject.next(value);
        await Promise.resolve();
    };
    const parent = '11'.repeat(32);
    const makeTemplate = (height: number, previousblockhash: string) => ({
        version: 0x20000000, rules: ['segwit'], vbavailable: {}, vbrequired: 0,
        previousblockhash, transactions: [], coinbaseaux: {}, coinbasevalue: 5000000000,
        longpollid: `lp-${height}-${previousblockhash}`, target: `7fffff${'00'.repeat(29)}`,
        mintime: Math.floor(Date.now() / 1000) - 1, mutable: ['time', 'transactions', 'prevblock'],
        noncerange: '00000000ffffffff', sigoplimit: 80000, sizelimit: 4000000,
        weightlimit: 4000000, curtime: Math.floor(Date.now() / 1000), bits: '207fffff',
        height, default_witness_commitment: '', capabilities: ['proposal'],
    } as any);

    it('carries RPC refresh provenance through the public template', async () => {
        const templates = new Subject<any>();
        const jobs = new StratumV1JobsService({ blockTemplate$: templates.asObservable() } as any, undefined,
            new ConfigService({ NETWORK: 'regtest' }));
        const published = [];
        jobs.newMiningJob$.subscribe(value => published.push(value));
        try {
            await emit(templates, { ...makeTemplate(101, parent), refreshSource: 'zmq_hashblock' });
            expect(published[0].blockData).toMatchObject({ source: 'GBT', trigger: 'zmq_hashblock' });
        } finally { jobs.onModuleDestroy(); }
    });

    it('publishes only template changes and retains old jobs briefly across clean jobs', async () => {
        const templates = new Subject<any>();
        const rpc = { blockTemplate$: templates.asObservable() } as any;
        const jobs = new StratumV1JobsService(rpc, undefined,
            { get: key => key === 'NETWORK' ? 'regtest' : undefined } as unknown as ConfigService);
        const published = [];
        jobs.newMiningJob$.subscribe(value => published.push(value));
        await emit(templates, makeTemplate(101, parent));
        await emit(templates, makeTemplate(101, parent));
        expect(published).toHaveLength(1);
        const firstId = published[0].blockData.id;
        await emit(templates, makeTemplate(102, '22'.repeat(32)));
        expect(published).toHaveLength(2);
        expect(jobs.getJobTemplateById(firstId)).toBeTruthy();
        expect(published[1].blockData.clearJobs).toBe(true);
        jobs.onModuleDestroy();
    });

    it.each([1, 2, 3, 4, 5])('preserves Merkle roots and branches for %i non-coinbase transactions', count => {
        const templates = new Subject<any>();
        const jobs = new StratumV1JobsService({ blockTemplate$: templates.asObservable() } as any);
        try {
            const input = makeTemplate(101, parent);
            input.transactions = Array.from({ length: count }, (_, index) => {
                const tx = new bitcoinjs.Transaction();
                tx.addInput(Buffer.alloc(32, index + 1), 0, 0xfffffffe);
                tx.addOutput(Buffer.from([bitcoinjs.opcodes.OP_TRUE]), BigInt(1000));
                return { data: tx.toHex() };
            });
            const template = (jobs as any).buildGbtJob(input);
            let root = template.block.transactions[0].getHash(false);
            for (const branch of template.merkle_branch) {
                root = bitcoinjs.crypto.hash256(Buffer.concat([root, Buffer.from(branch, 'hex')]));
            }
            const expectedRoot = bitcoinjs.Block.calculateMerkleRoot(template.block.transactions);
            expect(template.block.merkleRoot).toEqual(expectedRoot);
            expect(root).toEqual(expectedRoot);
        } finally { jobs.onModuleDestroy(); }
    });

    it('retains the newest sixteen jobs per owner beyond the global threshold, including stable timestamp ties', () => {
        const templates = new Subject<any>();
        const jobs = new StratumV1JobsService({ blockTemplate$: templates.asObservable() } as any);
        const now = Date.now();
        const input = Array.from({ length: 5000 }, (_, index) => ({
            jobId: `job-${index}`, ownerId: index % 7 === 0 ? 'busy-owner' : `owner-${index % 123}`,
            creation: index % 53 === 0 ? now - 300001 : now - (index % 10) * 1000,
        }));
        const eligible = input.filter(job => job.creation >= now - 300000);
        const expected = new Set<string>();
        for (const owner of new Set(eligible.map(job => job.ownerId))) {
            for (const job of eligible.filter(job => job.ownerId === owner).sort((a, b) => b.creation - a.creation).slice(0, 16)) {
                expected.add(job.jobId);
            }
        }
        const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
        try {
            for (const job of input) jobs.addJob(job as MiningJob);
            (jobs as any).pruneJobs();
            expect(new Set(Object.keys(jobs.jobs))).toEqual(expected);
            expect(jobs.getJobById('job-0')).toBeUndefined();
        } finally { jobs.onModuleDestroy(); clock.mockRestore(); }
    });

    it('preserves all unexpired jobs at the global pruning threshold', () => {
        const templates = new Subject<any>();
        const jobs = new StratumV1JobsService({ blockTemplate$: templates.asObservable() } as any);
        try {
            for (let index = 0; index < 4096; index++) {
                jobs.addJob({ jobId: `job-${index}`, ownerId: 'same-owner', creation: Date.now() } as MiningJob);
            }
            (jobs as any).pruneJobs();
            expect(Object.keys(jobs.jobs)).toHaveLength(4096);
        } finally { jobs.onModuleDestroy(); }
    });

    // Historical mainnet blocks 1 and 2: real linked headers and difficulty-one PoW.
    const first = parseBitcoinP2pHeader(Buffer.from(
        '010000006fe28c0ab6f1b372c1a6a246ae63f74f931e8365e15a089c68d6190000000000' +
        '982051fd1e4ba744bbbe680e1fee14677ba1a3c3540bf7b1cdb606e857233e0e61bc6649ffff001d01e36299', 'hex'), 'first:8333');
    const second = parseBitcoinP2pHeader(Buffer.from(
        '010000004860eb18bf1b1620e37e9490fc8a427514416fd75159ab86688e9a8300000000' +
        'd5fdcc541e25de1c7a5addedf24858b8bb665c9f36ef744ee42c316022c90f9bb0bc6649ffff001d08d2bd61', 'hex'), 'second:8333');
    const mainnetTemplate = (height = 1, hash = first.previousBlockHash) => ({
        ...makeTemplate(height, hash), bits: '1d00ffff', target: (0xffffn << 208n).toString(16).padStart(64, '0'),
        mintime: first.time, curtime: first.time, version: 0x20000000,
    });
    const setupFast = (network = 'mainnet') => {
        const templates = new Subject<any>();
        const announcements = new Subject<BitcoinP2pHeaderAnnouncement>();
        const peer = {
            announcements$: announcements.asObservable(), setLocalTip: jest.fn(),
            setAuthoritativeTip: jest.fn(), markFastBlockPublished: jest.fn(),
        };
        const rpc = { blockTemplate$: templates.asObservable(), refreshBlockTemplate: jest.fn().mockRejectedValue(new Error('Core is behind')) };
        const jobs = new StratumV1JobsService(rpc as any, peer as any, new ConfigService({ NETWORK: network }));
        const published: any[] = [];
        jobs.newMiningJob$.subscribe(value => published.push(value));
        return { templates, announcements, peer, rpc, jobs, published };
    };

    it.each([
        ['longpoll', 'zmq_hashblock'], ['zmq_hashblock', 'longpoll'],
        ['p2p_fast', 'longpoll'], ['p2p_fast', 'zmq_hashblock'],
        ['longpoll', 'p2p_fast'], ['zmq_hashblock', 'p2p_fast'],
    ])('logs the new tip hash when %s publishes clean work before %s', async (winner, later) => {
        configurePoolLogging('info');
        await flushPoolLogs();
        const logs = jest.spyOn(console, 'log').mockImplementation();
        const writer = capturePoolLogWrites();
        const { jobs, templates, announcements, published, rpc } = setupFast();
        try {
            await emit(templates, mainnetTemplate());
            await flushPoolLogs();
            logs.mockClear(); writer.mockClear();
            const deliver = (source: string) => source === 'p2p_fast' ? announcements.next({ ...first, height: 1 }) :
                templates.next({ ...mainnetTemplate(2, first.blockHash), refreshSource: source });
            deliver(winner);
            await Promise.resolve();
            expect(writer).not.toHaveBeenCalled(); // Not even log I/O before public fan-out.
            deliver(later);
            await Promise.resolve();
            await flushPoolLogs();
            const clean = logs.mock.calls.map(([line]) => line as string)
                .filter(line => line.includes('template_published') && line.includes('clean_jobs=true'));
            expect(clean).toHaveLength(1);
            expect(clean[0]).toContain(`source="${winner}"`);
            expect(clean[0]).toContain(`hash="${first.blockHash}"`);
            expect(published[1].block.prevHash).toEqual(Buffer.from(first.blockHash, 'hex').reverse());
            expect(rpc.refreshBlockTemplate).not.toHaveBeenCalled();
        } finally { jobs.onModuleDestroy(); await flushPoolLogs(); writer.mockRestore(); logs.mockRestore(); }
    });

    it('logs the same tip hash when full work inherits clean from a coalesced fast job', async () => {
        await flushPoolLogs();
        const logs = jest.spyOn(console, 'log').mockImplementation();
        const writer = capturePoolLogWrites();
        const { jobs, templates, announcements, published } = setupFast();
        try {
            await emit(templates, mainnetTemplate());
            await flushPoolLogs(); logs.mockClear();
            announcements.next({ ...first, height: 1 });
            templates.next({ ...mainnetTemplate(2, first.blockHash), refreshSource: 'zmq_hashblock' });
            await Promise.resolve();
            await flushPoolLogs();
            const line = logs.mock.calls.map(([value]) => value as string).find(value => value.includes('template_published'));
            expect(line).toContain('source="zmq_hashblock"');
            expect(line).toContain('clean_jobs=true');
            expect(line).toContain(`hash="${first.blockHash}"`);
            expect(published[1].blockData.clearJobs).toBe(true);
            expect(jobs.getJobTemplateById(published[1].blockData.id).blockData.clearJobs).toBe(false);
        } finally { jobs.onModuleDestroy(); await flushPoolLogs(); writer.mockRestore(); logs.mockRestore(); }
    });

    it('publishes linked mainnet headers without waiting for Core and retains the authoritative broadcast tip', async () => {
        const { jobs, templates, announcements, published, peer, rpc } = setupFast();
        try {
            await emit(templates, mainnetTemplate());
            announcements.next({ ...first, height: 1 });
            announcements.next({ ...second, height: 2 });
            expect(peer.setLocalTip).toHaveBeenLastCalledWith(second.blockHash, 2);
            expect(Object.values(jobs.blocks).map(job => job.blockData.height)).toEqual([1, 2, 3]);
            expect(published).toHaveLength(1); // fan-out has not run inside this header burst.
            await Promise.resolve();
            expect(published.map(job => job.blockData.source)).toEqual(['GBT', 'P2P_FAST']);
            expect(published.map(job => job.blockData.height)).toEqual([1, 3]);
            expect(published[1].block.prevHash).toEqual(Buffer.from(second.blockHash, 'hex').reverse());
            expect(published[1].blockData.minTime).toBe(second.time + 1);
            expect(published[1].block.version).toBe(0x20000000);
            expect(published[1].blockData.coinbasevalue).toBe(5000000000);
            expect(rpc.refreshBlockTemplate).not.toHaveBeenCalled();
            expect(peer.setLocalTip).toHaveBeenLastCalledWith(second.blockHash, 2);
            expect(peer.setAuthoritativeTip).toHaveBeenCalledTimes(1);
            expect(peer.setAuthoritativeTip).toHaveBeenLastCalledWith(first.previousBlockHash, 0);
            expect(peer.markFastBlockPublished.mock.calls).toEqual([[first.peer], [second.peer]]);
            await (jobs as any).onP2pHeader({ ...second, peer: 'duplicate:8333', height: 3 });
            expect(published).toHaveLength(2);
            await emit(templates, mainnetTemplate(2, first.blockHash)); // Core has only caught up with the first child.
            expect(published).toHaveLength(2);
            await emit(templates, mainnetTemplate(3, second.blockHash));
            expect(published[2].blockData.source).toBe('GBT');
            expect(published[2].blockData.clearJobs).toBe(false);
            expect(peer.setAuthoritativeTip).toHaveBeenLastCalledWith(second.blockHash, 2);
        } finally { jobs.onModuleDestroy(); }
    });

    it('coalesces fast-to-full same-tip work without losing clean or mutating retained assignments', async () => {
        const { jobs, templates, announcements, published } = setupFast();
        try {
            await emit(templates, mainnetTemplate());
            announcements.next({ ...first, height: 1 });
            const fast = Object.values(jobs.blocks).find(job => job.blockData.source === 'P2P_FAST');
            const before = JSON.stringify(fast);
            templates.next(mainnetTemplate(2, first.blockHash));
            const authoritative = Object.values(jobs.blocks).at(-1);
            expect(authoritative.blockData.clearJobs).toBe(false);
            expect(published).toHaveLength(1);
            await Promise.resolve();
            expect(published).toHaveLength(2);
            expect(published[1].blockData.source).toBe('GBT');
            expect(published[1].blockData.clearJobs).toBe(true);
            expect(jobs.getJobTemplateById(authoritative.blockData.id)).toBe(authoritative);
            expect(authoritative.blockData.clearJobs).toBe(false);
            expect(jobs.getJobTemplateById(fast.blockData.id)).toBe(fast);
            expect(JSON.stringify(fast)).toBe(before);
        } finally { jobs.onModuleDestroy(); }
    });

    it('cancels a pending notification when work is invalidated or the service stops', async () => {
        const { jobs, templates, published } = setupFast();
        templates.next(mainnetTemplate());
        (jobs as any).invalidateWork();
        await Promise.resolve();
        expect(published).toHaveLength(0);
        templates.next(mainnetTemplate());
        jobs.onModuleDestroy();
        await Promise.resolve();
        expect(published).toHaveLength(0);
        expect((jobs as any).pendingNotification).toBeUndefined();
    });

    it('builds a coinbase-only fast block without a witness commitment', async () => {
        const { jobs, templates, published } = setupFast('bitcoin');
        try {
            await emit(templates, mainnetTemplate());
            await (jobs as any).onP2pHeader({ ...first, height: 1 });
            const fast = published[1];
            const payout = bitcoinjs.payments.p2wpkh({ hash: Buffer.alloc(20, 1) }).address;
            const job = new MiningJob(new ConfigService(), bitcoinjs.networks.bitcoin, 'fast', payout, fast);
            const header = job.buildHeader(fast, 0, 0, '11'.repeat(8), '22'.repeat(4), fast.block.timestamp);
            const block = job.buildBlock(fast, header, '11'.repeat(8), '22'.repeat(4));
            expect(block.transactions).toHaveLength(1);
            expect(block.transactions[0].outs).toHaveLength(1);
            expect(block.transactions[0].outs[0].value).toBe(BigInt(5000000000));
            expect(block.transactions[0].hasWitnesses()).toBe(false);
            expect(block.checkTxRoots()).toBe(true);
            expect(block.witnessCommit).toBeUndefined();
        } finally { jobs.onModuleDestroy(); }
    });

    it('expires linked speculative headers, restores Core work and refuses expired parents', async () => {
        jest.useFakeTimers();
        const { jobs, templates, announcements, published, peer } = setupFast();
        try {
            await emit(templates, mainnetTemplate());
            announcements.next({ ...first, height: 1 });
            await jest.advanceTimersByTimeAsync(4000);
            announcements.next({ ...second, height: 2 });
            await emit(templates, mainnetTemplate(2, first.blockHash));
            expect(published.at(-1).blockData.source).toBe('P2P_FAST');
            await jest.advanceTimersByTimeAsync(1000);
            expect(published.at(-1).blockData.source).toBe('GBT');
            expect(published.at(-1).blockData.height).toBe(2);
            expect(published.at(-1).blockData.clearJobs).toBe(true);
            expect(peer.setLocalTip).toHaveBeenLastCalledWith(first.blockHash, 1);
            const count = published.length;
            announcements.next({ ...second, height: 2 });
            expect(published).toHaveLength(count);
        } finally { jobs.onModuleDestroy(); jest.useRealTimers(); }
    });

    it.each(['regtest', 'testnet'])('keeps %s on full GBT jobs', async network => {
        const { jobs, templates, published } = setupFast(network);
        try {
            await emit(templates, mainnetTemplate());
            await (jobs as any).onP2pHeader(first);
            expect(published).toHaveLength(1);
        } finally { jobs.onModuleDestroy(); }
    });

    it.each([
        { label: 'next-height retarget boundary', template: () => mainnetTemplate(2015), header: () => ({ ...first, height: 2015 }) },
        { label: 'required version bits', template: () => ({ ...mainnetTemplate(), version: 0x20001000, vbrequired: 0x1000 }), header: () => first },
        { label: 'wrong inferred height', template: () => mainnetTemplate(), header: () => ({ ...first, height: 2 }) },
        { label: 'height overflow', template: () => mainnetTemplate(0x7fffffff), header: () => ({ ...first, height: 0xffffffff }) },
        { label: 'header time below minimum', template: () => ({ ...mainnetTemplate(), mintime: first.time + 1, curtime: first.time + 1 }), header: () => first },
        { label: 'obsolete signed version', template: () => mainnetTemplate(388381), header: () => ({ ...first, height: 388381 }) },
    ])('rejects $label before publication', async ({ template, header }) => {
        const { jobs, templates, published, peer } = setupFast();
        try {
            await emit(templates, template());
            await (jobs as any).onP2pHeader(header());
            expect(published).toHaveLength(1);
            expect(peer.markFastBlockPublished).not.toHaveBeenCalled();
        } finally { jobs.onModuleDestroy(); }
    });

    it('ignores headers when their session or the jobs service has stopped', async () => {
        const { jobs, templates, announcements, published, peer } = setupFast();
        await emit(templates, mainnetTemplate());
        const session = new AbortController();
        session.abort();
        announcements.next({ ...first, height: 1, signal: session.signal });
        expect(published).toHaveLength(1);
        jobs.onModuleDestroy();
        announcements.next({ ...first, height: 1 });
        (jobs as any).onP2pHeader(first);
        expect(peer.markFastBlockPublished).not.toHaveBeenCalled();
    });

    it('independently rehashes parsed transport announcements before publishing fast work', async () => {
        const { jobs, templates, announcements, published, peer } = setupFast();
        try {
            await emit(templates, mainnetTemplate());
            const tampered = Buffer.from(first.header);
            tampered[79] ^= 1;
            announcements.next({ ...first, header: tampered, height: 1 });
            expect(published).toHaveLength(1);
            expect(peer.markFastBlockPublished).not.toHaveBeenCalled();
            announcements.next({ ...first, height: 1 });
            await Promise.resolve();
            expect(published).toHaveLength(2);
        } finally { jobs.onModuleDestroy(); }
    });

    it('applies a same-tip version requirement change before accepting more headers', async () => {
        const { jobs, templates, announcements, published, peer } = setupFast();
        try {
            await emit(templates, mainnetTemplate());
            await emit(templates, { ...mainnetTemplate(), version: 0x20001000, vbrequired: 0x1000 });
            expect(published).toHaveLength(2);
            announcements.next(first);
            expect(peer.markFastBlockPublished).not.toHaveBeenCalled();
        } finally { jobs.onModuleDestroy(); }
    });

    it.each(['mainnet', 'bitcoin', 'testnet'])('rejects a regtest GBT target on %s and withdraws previously valid work', async network => {
        const { jobs, templates, published } = setupFast(network);
        const error = jest.spyOn(console, 'error').mockImplementation();
        try {
            await emit(templates, mainnetTemplate());
            const firstId = published[0].blockData.id;
            await emit(templates, makeTemplate(2, '22'.repeat(32)));
            expect(published).toHaveLength(1);
            expect(jobs.isReady).toBe(false);
            expect(jobs.getJobTemplateById(firstId)).toBeUndefined();
            await emit(templates, mainnetTemplate(2, '22'.repeat(32)));
            expect(jobs.isReady).toBe(true);
            expect(published).toHaveLength(2);
            expect(published[1].blockData.clearJobs).toBe(true);
        } finally { jobs.onModuleDestroy(); error.mockRestore(); }
    });

    it('withdraws all work after an inconsistent new-parent witness commitment and recovers only after a fully valid GBT', async () => {
        const templates = new Subject<any>();
        const availability = new BehaviorSubject(true);
        const rpc = { blockTemplate$: templates.asObservable(), availability$: availability.asObservable() };
        const jobs = new StratumV1JobsService(rpc as any, undefined, new ConfigService({ NETWORK: 'regtest' }));
        const published = [];
        const states = [];
        jobs.newMiningJob$.subscribe(value => published.push(value));
        jobs.availability$.subscribe(value => states.push(value));
        const error = jest.spyOn(console, 'error').mockImplementation();
        try {
            const initial = makeTemplate(101, parent);
            await emit(templates, initial);
            const firstId = published[0].blockData.id;
            jobs.addJob({ jobId: 'miner-job', ownerId: 'miner', creation: Date.now() } as any);
            await emit(templates, { ...makeTemplate(102, '22'.repeat(32)), default_witness_commitment: `6a24aa21a9ed${'ff'.repeat(32)}` });
            expect(published).toHaveLength(1);
            expect(jobs.isReady).toBe(false);
            expect(states.at(-1)).toBe(false);
            expect(jobs.getJobTemplateById(firstId)).toBeUndefined();
            expect(jobs.getJobById('miner-job')).toBeUndefined();
            // RPC connectivity is insufficient to declare a rejected job usable.
            availability.next(true);
            expect(jobs.isReady).toBe(false);
            expect(states.at(-1)).toBe(false);
            await emit(templates, initial);
            expect(jobs.isReady).toBe(true);
            expect(published).toHaveLength(2);
            expect(published[1].blockData.clearJobs).toBe(true);
            expect(published[1].blockData.id).not.toBe(firstId);
        } finally { jobs.onModuleDestroy(); error.mockRestore(); }
    });

    it.each([
        { label: 'target mismatch', patch: { target: '00'.repeat(32) } },
        { label: 'missing base-version requirement', patch: { vbrequired: 0x2000 } },
        { label: 'malformed transaction', patch: { transactions: [{ data: '00' }] } },
    ])('fails closed on $label even when an old-parent GBT would otherwise be deferred behind fast work', async ({ patch }) => {
        const { jobs, templates, announcements, published } = setupFast();
        const error = jest.spyOn(console, 'error').mockImplementation();
        try {
            await emit(templates, mainnetTemplate());
            announcements.next({ ...first, height: 1 });
            await Promise.resolve();
            expect(published.at(-1).blockData.source).toBe('P2P_FAST');
            await emit(templates, { ...mainnetTemplate(), ...patch });
            expect(jobs.isReady).toBe(false);
            expect(Object.keys(jobs.blocks)).toEqual([]);
            announcements.next({ ...second, height: 2 });
            expect(published).toHaveLength(2);
        } finally { jobs.onModuleDestroy(); error.mockRestore(); }
    });
});
