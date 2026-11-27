import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bitcoin from 'bitcoinjs-lib';
import { promises as fs } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Subscription } from 'rxjs';
import { BlocksService } from '../ORM/blocks/blocks.service';
import { MinerStatisticsService } from '../ORM/miner-statistics/miner-statistics.service';
import { BitcoinRpcService } from './bitcoin-rpc.service';
import { PoolLogger } from '../utils/pool-logger';

export interface BlockSubmission {
    blockData: string;
    height: number;
    minerAddress: string;
    worker: string;
    sessionId: string;
}

interface PendingBlock {
    version: 1;
    hash: string;
    block: BlockSubmission;
    attempts: number;
    accepted: boolean;
    resetRequired: boolean;
    rejection?: string;
    lastError?: string;
    waitingForParent: boolean;
    nextAttemptAt: number;
    done?: boolean;
}

/** Submit-first scheduling with one consumer and durable candidate records. */
@Injectable()
export class BitcoinBlockSubmitService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new PoolLogger('block-submit');
    private readonly pending = new Map<string, PendingBlock>();
    private readonly completed = new Set<string>();
    private readonly pendingDirectory: string;
    private readonly failedDirectory: string;
    private readonly retryDelay: number;
    private readonly shutdownTimeout: number;
    private chainVersion = 0;
    private subscription?: Subscription;
    private ready = false;
    private stopping = false;
    private worker?: Promise<void>;
    private stopPromise?: Promise<void>;
    private timer?: NodeJS.Timeout;
    private storageTail: Promise<unknown> = Promise.resolve();
    private readonly acknowledgements = new Map<string, Promise<void>>();

    constructor(config: ConfigService, private readonly rpc: BitcoinRpcService,
        private readonly blocks: BlocksService, private readonly minerStatistics: MinerStatisticsService) {
        const root = resolve(config.get<string>('BLOCK_SUBMIT_DATA_DIR') ||
            dirname(config.get<string>('DATABASE_PATH') || './DB/solo-pool.sqlite'));
        this.pendingDirectory = join(root, 'pending-blocks');
        this.failedDirectory = join(root, 'failed-blocks');
        this.retryDelay = this.readMilliseconds(config, 'BLOCK_SUBMIT_RETRY_DELAY_MS', 1000, 60000);
        this.shutdownTimeout = this.readMilliseconds(config, 'BLOCK_SUBMIT_SHUTDOWN_TIMEOUT_MS', 20000, 120000);
    }

    get pendingCount(): number { return this.pending.size; }

    async onModuleInit(): Promise<void> {
        await fs.mkdir(this.pendingDirectory, { recursive: true });
        await fs.mkdir(this.failedDirectory, { recursive: true });
        for (const name of (await fs.readdir(this.pendingDirectory)).filter(name => name.endsWith('.json'))) {
            const file = join(this.pendingDirectory, name);
            try {
                if ((await fs.stat(file)).size > 16 * 1024 * 1024) throw new Error('Pending block file exceeds 16 MiB');
                const stored: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
                const entry = this.restore(stored, name);
                this.pending.set(entry.hash, entry);
            } catch (error) {
                // Preserve malformed records for inspection, rather than retrying arbitrary data.
                this.logger.error('pending_block_recovery_failed', { file: name, error: this.message(error) });
                await fs.rename(file, join(this.failedDirectory, `corrupt-${name}`));
            }
        }
        this.subscription = this.rpc.blockTemplate$.subscribe(() => {
            this.chainVersion++;
            for (const entry of this.pending.values()) {
                if (entry.waitingForParent) entry.nextAttemptAt = Date.now();
            }
            this.schedule();
        });
        this.ready = true;
        this.logger.info('submit_queue_ready', { pending: this.pending.size,
            pending_dir: this.pendingDirectory, failed_dir: this.failedDirectory });
        this.schedule();
    }

    /** Start RPC promptly, but acknowledge only after the candidate is durable. */
    async submit(block: BlockSubmission): Promise<void> {
        if (!this.ready || this.stopping) throw new Error('Block submit queue is not running');
        const owned = { ...block, blockData: block.blockData?.toLowerCase() };
        const hash = this.validateBlock(owned);
        if (this.acknowledgements.has(hash)) return this.acknowledgements.get(hash);
        if (this.completed.has(hash)) return;
        if (this.pending.has(hash)) { await this.persist(this.pending.get(hash)); return; }
        const entry: PendingBlock = { version: 1, hash, block: owned, attempts: 0,
            accepted: false, resetRequired: false, waitingForParent: false, nextAttemptAt: Date.now() };
        this.pending.set(hash, entry);
        this.logger.info('block_queued', { hash, height: owned.height, address: owned.minerAddress,
            worker: owned.worker, en1: owned.sessionId, pending: this.pending.size, durable: false });
        const ownership = this.persist(entry).catch(error => {
            // Core acceptance is also a transfer of ownership. Otherwise the caller
            // must not receive success, while the queue keeps trying in memory.
            if (!entry.accepted && !entry.done) throw error;
        });
        this.acknowledgements.set(hash, ownership);
        this.schedule();
        try { await ownership; }
        finally { this.acknowledgements.delete(hash); }
    }

    public async readiness(): Promise<{ ready: boolean; reason?: string }> {
        if (!this.ready || this.stopping) return { ready: false, reason: 'Block submit queue is not running' };
        try {
            for (const directory of [this.pendingDirectory, this.failedDirectory]) {
                const probe = join(directory, `.health-${randomBytes(8).toString('hex')}`);
                const handle = await fs.open(probe, 'wx', 0o600);
                try { await handle.writeFile('ready'); await handle.sync(); }
                finally { await handle.close(); await fs.unlink(probe); }
            }
            if ([...this.pending.values()].some(entry => entry.lastError && !entry.waitingForParent)) {
                return { ready: false, reason: 'Block submission retry is pending' };
            }
            return { ready: true };
        } catch { return { ready: false, reason: 'Block submission storage is not writable' }; }
    }

    private schedule(): void {
        if (!this.ready || this.stopping) return;
        clearTimeout(this.timer);
        this.timer = undefined;
        if (this.worker) return;
        let next = Infinity;
        for (const entry of this.pending.values()) next = Math.min(next, entry.nextAttemptAt);
        if (!Number.isFinite(next)) return;
        if (next > Date.now()) {
            this.timer = setTimeout(() => { this.timer = undefined; this.schedule(); }, next - Date.now());
            return;
        }
        // Assign the worker before its body runs, including empty/closed-queue paths.
        this.worker = Promise.resolve().then(() => this.drain()).catch(error => {
            this.logger.error('submit_worker_failed', { error: this.message(error) });
        }).finally(() => {
            this.worker = undefined;
            this.schedule();
        });
    }

    private async drain(): Promise<void> {
        while (!this.stopping) {
            const entry = Array.from(this.pending.values()).find(candidate => candidate.nextAttemptAt <= Date.now());
            if (!entry) return;
            await this.attempt(entry);
            if (this.pending.has(entry.hash)) {
                // A GBT arriving during RPC can make this candidate due immediately.
                // Rotate it so that waiting-for-parent work cannot starve later blocks.
                this.pending.delete(entry.hash);
                this.pending.set(entry.hash, entry);
            }
        }
    }

    private async attempt(entry: PendingBlock): Promise<void> {
        const observedVersion = this.chainVersion;
        try {
            if (!entry.accepted && entry.rejection === undefined) {
                entry.attempts++;
                this.logger.info('block_submit_attempt', { hash: entry.hash, height: entry.block.height, attempt: entry.attempts });
                const result = await this.rpc.SUBMIT_BLOCK(entry.block.blockData);
                if (result === null || result?.toLowerCase() === 'duplicate') {
                    entry.accepted = true;
                    this.logger.info('block_accepted', { hash: entry.hash, height: entry.block.height,
                        result: result === null ? 'accepted' : result, attempt: entry.attempts });
                }
                else if (['prev-blk-not-found', 'inconclusive', 'duplicate-inconclusive'].includes(result?.toLowerCase())) {
                    entry.waitingForParent = result.toLowerCase() === 'prev-blk-not-found';
                    entry.lastError = result;
                } else {
                    if (typeof result !== 'string' || !result) throw new Error('Invalid submitblock result');
                    entry.rejection = result;
                }
            }
            if (this.stopping) { await this.persist(entry); return; }
            if (entry.accepted) {
                const inserted = await this.blocks.save(entry.block);
                if (inserted !== false) entry.resetRequired = true;
                if (entry.resetRequired) {
                    await this.minerStatistics.resetBestDifficultyAndShares();
                    entry.resetRequired = false;
                }
                await this.finish(entry);
                return;
            }
            if (entry.rejection !== undefined) {
                await this.store(async () => this.atomicWrite(join(this.failedDirectory, `${entry.hash}.json`), entry));
                await this.finish(entry);
                this.logger.error('block_rejected', { hash: entry.hash, height: entry.block.height,
                    reason: entry.rejection, attempts: entry.attempts, archived_dir: this.failedDirectory });
                return;
            }
        } catch (error) {
            entry.lastError = this.message(error);
            this.logger.error('block_submit_deferred', { hash: entry.hash, height: entry.block.height,
                attempt: entry.attempts, error: entry.lastError, accepted: entry.accepted });
        }
        // Neither an RPC exception nor a failed disk write relinquishes ownership.
        try { await this.persist(entry); }
        catch (error) { this.logger.error('pending_block_persist_failed', { hash: entry.hash,
            error: this.message(error), retained_in_memory: true }); }
        const delay = Math.min(60000, this.retryDelay * 2 ** Math.min(Math.max(0, entry.attempts - 1), 10));
        entry.nextAttemptAt = entry.waitingForParent && observedVersion !== this.chainVersion ? Date.now() : Date.now() + delay;
        this.logger.warn('block_retry_scheduled', { hash: entry.hash, height: entry.block.height,
            attempt: entry.attempts, reason: entry.lastError, waiting_for_parent: entry.waitingForParent,
            retry_ms: Math.max(0, entry.nextAttemptAt - Date.now()), accepted: entry.accepted });
    }

    private async finish(entry: PendingBlock): Promise<void> {
        // Serialize deletion with shutdown persistence so a completed file cannot reappear.
        await this.store(async () => {
            await fs.unlink(join(this.pendingDirectory, `${entry.hash}.json`)).catch(error => {
                if (error.code !== 'ENOENT') throw error;
            });
            entry.done = true;
            this.pending.delete(entry.hash);
            this.completed.add(entry.hash);
            if (this.completed.size > 4096) this.completed.delete(this.completed.values().next().value);
        });
    }

    private persist(entry: PendingBlock): Promise<void> {
        return this.store(async () => {
            if (!entry.done) await this.atomicWrite(join(this.pendingDirectory, `${entry.hash}.json`), entry);
        });
    }

    private store(action: () => Promise<void>): Promise<void> {
        const task = this.storageTail.then(action);
        this.storageTail = task.catch(() => undefined);
        return task;
    }

    private async atomicWrite(file: string, value: PendingBlock): Promise<void> {
        const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
        try {
            const handle = await fs.open(temporary, 'wx', 0o600);
            try {
                await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8');
                await handle.sync();
            } finally { await handle.close(); }
            await fs.rename(temporary, file);
            if (process.platform !== 'win32') {
                const directory = await fs.open(dirname(file), 'r');
                try { await directory.sync(); }
                finally { await directory.close(); }
            }
        } finally {
            await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
        }
    }

    private validateBlock(block: BlockSubmission): string {
        if (!block || typeof block.blockData !== 'string' || block.blockData.length < 162 ||
            block.blockData.length > 8000000 || block.blockData.length % 2 !== 0 || !/^[0-9a-f]+$/.test(block.blockData) ||
            !Number.isSafeInteger(block.height) || block.height < 1 ||
            !['minerAddress', 'worker', 'sessionId'].every(key => typeof block[key] === 'string')) {
            throw new Error('Invalid block submission metadata');
        }
        const blockBytes = bitcoin.Block.fromHex(block.blockData);
        if (!blockBytes.transactions?.length) throw new Error('Block submission has no transactions');
        return blockBytes.getId();
    }

    private restore(value: unknown, name: string): PendingBlock {
        if (!value || typeof value !== 'object') throw new Error('Invalid pending record');
        const stored = value as Partial<PendingBlock>;
        const hash = this.validateBlock(stored.block);
        if (stored.version !== 1 || stored.hash !== hash || name !== `${hash}.json` ||
            typeof stored.accepted !== 'boolean' || typeof stored.resetRequired !== 'boolean' ||
            (stored.rejection !== undefined && (typeof stored.rejection !== 'string' || !stored.rejection.trim())) ||
            (stored.accepted && stored.rejection !== undefined) || (!stored.accepted && stored.resetRequired)) {
            throw new Error('Pending block identity or state mismatch');
        }
        return { version: 1, hash, block: { ...stored.block }, attempts: 0,
            accepted: stored.accepted, resetRequired: stored.resetRequired, rejection: stored.rejection,
            waitingForParent: false, nextAttemptAt: Date.now() };
    }

    private message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

    private readMilliseconds(config: ConfigService, key: string, fallback: number, maximum: number): number {
        const raw = config.get<string | number>(key);
        if (raw === undefined || raw === null || raw === '') return fallback;
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error(`${key} must be an integer from 1 to ${maximum}`);
        return value;
    }

    onModuleDestroy(): Promise<void> {
        if (this.stopPromise) return this.stopPromise;
        this.stopping = true;
        this.subscription?.unsubscribe();
        clearTimeout(this.timer);
        this.stopPromise = Promise.resolve().then(async () => {
            // Persist queued and in-flight ownership before waiting on a slow RPC.
            for (const entry of this.pending.values()) await this.persist(entry);
            if (this.worker) {
                let timer: NodeJS.Timeout;
                try {
                    await Promise.race([this.worker, new Promise<void>(resolve => { timer = setTimeout(resolve, this.shutdownTimeout); })]);
                } finally { clearTimeout(timer); }
            }
            for (const entry of this.pending.values()) await this.persist(entry);
            await this.storageTail;
        });
        return this.stopPromise;
    }
}
