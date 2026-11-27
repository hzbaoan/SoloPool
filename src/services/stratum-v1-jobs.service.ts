import { doubleSha256 } from '../utils/hashes';
import { Injectable, Optional, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bitcoinjs from 'bitcoinjs-lib';
import { BehaviorSubject, type Observable, ReplaySubject, type Subscription } from 'rxjs';
import { shareReplay } from 'rxjs/operators';
import type { IBlockTemplate } from '../models/bitcoin-rpc/IBlockTemplate';
import type { MiningJob } from '../models/MiningJob';
import { BitcoinP2pFastService, type BitcoinP2pHeaderAnnouncement } from './bitcoin-p2p-fast.service';
import { BitcoinRpcService } from './bitcoin-rpc.service';
import { DifficultyUtils } from '../utils/difficulty.utils';
import { bitcoinTargetFromBits, validateBitcoinBlockTemplate } from './bitcoin-block-template';
import { PoolLogger } from '../utils/pool-logger';

export interface IJobTemplate {
    block: bitcoinjs.Block;
    merkle_branch: string[];
    blockData: {
        id: string;
        creation: number;
        coinbasevalue: number;
        networkDifficulty: number;
        height: number;
        clearJobs: boolean;
        minTime?: number;
        medianTimePast?: number;
        nonCoinbaseWeight?: number;
        versionRequired?: number;
        target?: string;
        source?: 'GBT' | 'P2P_FAST';
        trigger?: string;
        peer?: string;
    };
}

const RETAIN_JOB_MS = 5 * 60 * 1000;
const MAX_RETAINED_JOBS = 256;
const MAX_BLOCK_WEIGHT = 4000000;
const DIFF_ONE_TARGET = 0xffffn << 208n;

@Injectable()
export class StratumV1JobsService implements OnModuleDestroy {
    private readonly logger = new PoolLogger('jobs');
    public readonly newMiningJob$: Observable<IJobTemplate>;
    public latestJobId = 1;
    public latestJobTemplateId = 1;
    public jobs: Record<string, MiningJob> = Object.create(null);
    public blocks: Record<string, IJobTemplate> = Object.create(null);
    private readonly updates = new ReplaySubject<IJobTemplate>(1);
    private pendingNotification?: { templateId: string; clearJobs: boolean };
    private notificationScheduled = false;
    private readonly subscriptions: Subscription[] = [];
    private previousHash: string;
    private previousTemplateFingerprint: string;
    private fastTipHash: string;
    private stopped = false;
    private authoritativeTemplate?: IBlockTemplate;
    private fastStartedAt = 0;
    private fastExpiry?: NodeJS.Timeout;
    private readonly rejectedFastParents = new Set<string>();
    private readonly availability = new BehaviorSubject(true);
    public readonly availability$ = this.availability.asObservable();
    private readonly fastTimeoutMs: number;
    get isReady(): boolean { return !this.stopped && this.availability.value && !!this.activeTemplate; }
    get currentVersionRequired(): number { return this.activeTemplate?.blockData.versionRequired || 0; }

    constructor(
        bitcoinRpcService: BitcoinRpcService,
        @Optional() private readonly p2pFastService?: BitcoinP2pFastService,
        @Optional() private readonly configService?: ConfigService,
    ) {
        this.fastTimeoutMs = Number(configService?.get('BITCOIN_P2P_FAST_JOB_TIMEOUT_MS') || 5000);
        if (!Number.isInteger(this.fastTimeoutMs) || this.fastTimeoutMs < 100 || this.fastTimeoutMs > 60000) {
            throw new Error('BITCOIN_P2P_FAST_JOB_TIMEOUT_MS must be an integer from 100 to 60000');
        }
        this.newMiningJob$ = this.updates.asObservable().pipe(shareReplay({ refCount: true, bufferSize: 1 }));
        if (bitcoinRpcService.availability$) this.subscriptions.push(bitcoinRpcService.availability$.subscribe(available => {
            // A successful RPC probe cannot revive rejected work. Only a fully
            // built and validated template may make this service available again.
            if (!available) this.invalidateWork();
        }));
        this.subscriptions.push(bitcoinRpcService.blockTemplate$.subscribe({
            next: template => this.onGbtTemplate(template),
            error: error => this.logger.error('gbt_stream_failed', { error: error.message }),
        }));
        if (p2pFastService) {
            this.subscriptions.push(p2pFastService.announcements$.subscribe({
                next: header => {
                    // Validation and publication do no I/O. Finish before the decoder
                    // samples the height for the next frame in this same TCP chunk.
                    try { this.onP2pHeader(header); }
                    catch (error) { this.logger.warn('fast_job_rejected', {
                        peer: header.peer, hash: header.blockHash, error: error.message,
                    }); }
                },
            }));
        }
    }

    onModuleDestroy() {
        this.stopped = true;
        this.pendingNotification = undefined;
        clearTimeout(this.fastExpiry);
        this.availability.complete();
        this.subscriptions.forEach(subscription => { subscription.unsubscribe(); });
        this.updates.complete();
    }

    private onGbtTemplate(template: IBlockTemplate) {
        if (this.stopped) return;
        try {
            validateBitcoinBlockTemplate(template, this.configService?.get<string>('NETWORK') || 'mainnet');
            const fingerprint = [template.previousblockhash, template.height, template.version, template.bits,
                template.mintime, template.curtime, template.coinbasevalue, template.vbrequired, template.target,
                template.submitold ?? true, template.coinbaseaux?.flags, template.default_witness_commitment,
                ...template.transactions.map(tx => tx.txid || tx.hash || tx.data)].join(':');
            if (fingerprint === this.previousTemplateFingerprint && !this.activeFastTemplate) {
                this.logger.debug('template_ignored', { reason: 'unchanged', source: template.refreshSource || 'gbt',
                    height: template.height, template_id: this.activeTemplate?.blockData.id });
                return;
            }
            const job = this.buildGbtJob(template);
            this.authoritativeTemplate = template;
            // Validate even deferred templates: they may become the fallback
            // after speculative fast work expires.
            if (this.activeFastTemplate && template.height < this.activeFastTemplate.blockData.height &&
                Date.now() - this.fastStartedAt < this.fastTimeoutMs) {
                this.logger.debug('template_deferred', { reason: 'core_behind_fast_tip', source: template.refreshSource || 'gbt',
                    height: template.height, fast_height: this.activeFastTemplate.blockData.height,
                    fast_template_id: this.activeFastTemplate.blockData.id, elapsed_ms: Date.now() - this.fastStartedAt });
                return;
            }
            if (this.activeFastTemplate && template.height < this.activeFastTemplate.blockData.height) job.blockData.clearJobs = true;
            this.previousTemplateFingerprint = fingerprint;
            this.clearFast();
            this.p2pFastService?.setLocalTip(template.previousblockhash, template.height - 1);
            this.p2pFastService?.setAuthoritativeTip?.(template.previousblockhash, template.height - 1);
            this.publish(job);
        } catch (error) {
            this.invalidateWork();
            this.logger.error('template_rejected', { source: template.refreshSource || 'gbt',
                height: template.height, error: error.message });
        }
    }

    private invalidateWork(): void {
        if (this.activeTemplate) this.logger.warn('work_invalidated', { template_id: this.activeTemplate.blockData.id,
            height: this.activeTemplate.blockData.height, jobs: Object.keys(this.jobs).length });
        this.pendingNotification = undefined;
        this.jobs = Object.create(null);
        this.blocks = Object.create(null);
        this.activeTemplate = undefined;
        this.authoritativeTemplate = undefined;
        this.previousTemplateFingerprint = undefined;
        this.previousHash = undefined;
        this.clearFast();
        this.availability.next(false);
    }

    private get activeFastTemplate(): IJobTemplate | undefined {
        return this.activeTemplate?.blockData.source === 'P2P_FAST' ? this.activeTemplate : undefined;
    }

    private activeTemplate: IJobTemplate;

    private buildGbtJob(template: IBlockTemplate): IJobTemplate {
        const block = new bitcoinjs.Block();
        const placeholder = new bitcoinjs.Transaction();
        placeholder.version = 2;
        placeholder.addInput(Buffer.alloc(32), 0xffffffff, 0xffffffff);
        placeholder.ins[0].witness = [Buffer.alloc(32)];
        block.transactions = [placeholder, ...template.transactions.map(tx => bitcoinjs.Transaction.fromHex(tx.data))];
        const branches: string[] = [];
        let level: Buffer[] = block.transactions.map(tx => Buffer.from(tx.getHash(false)));
        const pair = level.length > 1 ? Buffer.allocUnsafe(64) : undefined;
        while (level.length > 1) {
            branches.push(Buffer.from(level[1]).toString('hex'));
            const next: Buffer[] = [];
            for (let i = 0; i < level.length; i += 2) {
                pair.set(level[i], 0);
                pair.set(level[i + 1] || level[i], 32);
                next.push(doubleSha256(pair));
            }
            level = next;
        }
        block.merkleRoot = level[0];
        block.version = template.version;
        block.bits = parseInt(template.bits, 16);
        block.prevHash = Buffer.from(template.previousblockhash, 'hex').reverse();
        const now = Math.floor(Date.now() / 1000);
        const minTime = Number.isSafeInteger(template.mintime) ? template.mintime : template.curtime;
        block.timestamp = Math.max(minTime || now, template.curtime || now, now);
        block.witnessCommit = bitcoinjs.Block.calculateMerkleRoot(block.transactions, true);
        if (template.default_witness_commitment) {
            const commitment = template.default_witness_commitment.toLowerCase();
            if (!/^6a24aa21a9ed[0-9a-f]{64}$/.test(commitment) ||
                commitment.slice(12) !== Buffer.from(block.witnessCommit).toString('hex')) {
                throw new Error('GBT default witness commitment does not match the transaction set');
            }
        }
        const difficulty = this.difficultyFromBits(block.bits);
        if (!Number.isFinite(difficulty) || difficulty <= 0) throw new Error('invalid compact target');
        const baseWeight = block.weight() - placeholder.weight();
        return {
            block, merkle_branch: branches,
            blockData: {
                id: (this.latestJobTemplateId++).toString(16), creation: Date.now(),
                coinbasevalue: template.coinbasevalue, height: template.height,
                clearJobs: this.previousHash !== template.previousblockhash ||
                    (template.submitold === false && this.activeTemplate?.blockData.source !== 'P2P_FAST'),
                minTime: minTime || now, versionRequired: template.vbrequired || 0, target: template.target,
                medianTimePast: minTime > 0 ? minTime - 1 : template.curtime,
                nonCoinbaseWeight: baseWeight, networkDifficulty: difficulty, source: 'GBT',
                trigger: template.refreshSource || 'gbt',
            },
        };
    }

    private onP2pHeader(header: BitcoinP2pHeaderAnnouncement): void {
        if (this.stopped || !header || header.signal?.aborted) return;
        if (!Buffer.isBuffer(header.header) || header.header.length !== 80 ||
            !/^[0-9a-f]{64}$/i.test(header.blockHash) || !/^[0-9a-f]{64}$/i.test(header.previousBlockHash)) {this.ignoreFastHeader(header, 'malformed_header'); return; 
        }
        const actualBlockHash = Buffer.from(doubleSha256(header.header)).reverse().toString('hex');
        const actualParentHash = Buffer.from(header.header.subarray(4, 36)).reverse().toString('hex');
        if (actualBlockHash !== header.blockHash.toLowerCase() ||
            actualParentHash !== header.previousBlockHash.toLowerCase() ||
            header.header.readUInt32LE(0) !== header.version ||
            header.header.readUInt32LE(68) !== header.time ||
            header.header.readUInt32LE(72) !== header.bits) { this.ignoreFastHeader(header, 'header_fields_mismatch'); return; }
        const parentJob = this.activeTemplate;
        if (!this.availability.value) { this.ignoreFastHeader(header, 'mining_unavailable'); return; }
        if (this.rejectedFastParents.has(header.blockHash.toLowerCase())) { this.ignoreFastHeader(header, 'expired_fast_parent'); return; }
        const network = (this.configService?.get<string>('NETWORK') || 'mainnet').toLowerCase();
        if (!parentJob) { this.ignoreFastHeader(header, 'no_active_template'); return; }
        if (!['mainnet', 'bitcoin'].includes(network)) { this.ignoreFastHeader(header, 'unsupported_network'); return; }
        if (this.fastTipHash === header.blockHash.toLowerCase()) { this.ignoreFastHeader(header, 'already_published'); return; }
        const announcedHeight = header.height ?? parentJob.blockData.height;
        if (!Number.isInteger(announcedHeight) || announcedHeight < 1 || announcedHeight >= 0xffffffff ||
            announcedHeight !== parentJob.blockData.height) { this.ignoreFastHeader(header, 'unexpected_height'); return; }
        const expectedParent = Buffer.from(parentJob.block.prevHash).reverse().toString('hex');
        const requiredVersion = parentJob.blockData.versionRequired || 0;
        if ((announcedHeight + 1) % 2016 === 0) { this.ignoreFastHeader(header, 'difficulty_retarget_boundary'); return; }
        if (requiredVersion !== 0) { this.ignoreFastHeader(header, 'mandatory_version_bits'); return; }
        if (header.previousBlockHash.toLowerCase() !== expectedParent.toLowerCase() ||
            header.bits !== parentJob.block.bits || header.time <= parentJob.blockData.medianTimePast ||
            header.time > Math.floor(Date.now() / 1000) + 7200) {
            const reason = header.previousBlockHash.toLowerCase() !== expectedParent.toLowerCase() ? 'parent_mismatch' :
                header.bits !== parentJob.block.bits ? 'bits_mismatch' : 'invalid_block_time';this.ignoreFastHeader(header, reason); return; 
        }
        if ((header.version & requiredVersion) !== requiredVersion) { this.ignoreFastHeader(header, 'required_version_missing'); return; }
        const target = parentJob.blockData.target;
        if (!/^[0-9a-f]{64}$/i.test(target || '') || !this.matchesCompactTarget(target, header.bits)) {this.ignoreFastHeader(header, 'target_mismatch'); return; 
        }
        const minVersion = parentJob.blockData.height >= 388381 ? 4 : parentJob.blockData.height >= 363725 ? 3 :
            parentJob.blockData.height >= 227931 ? 2 : -0x80000000;
        if ((header.version | 0) < minVersion) { this.ignoreFastHeader(header, 'obsolete_version'); return; }
        if (!DifficultyUtils.meetsTarget(BigInt(`0x${header.blockHash}`), header.bits)) { this.ignoreFastHeader(header, 'invalid_pow'); return; }
        // The local validated tip advances with each fast publication. Core's full
        // template may lag several linked headers; the successful fast path does no RPC.
        const height = announcedHeight + 1;
        const subsidy = this.blockSubsidy(height);
        const placeholder = new bitcoinjs.Transaction();
        placeholder.version = 2;
        placeholder.addInput(Buffer.alloc(32), 0xffffffff, 0xffffffff);
        const block = new bitcoinjs.Block();
        block.transactions = [placeholder];
        block.version = parentJob.block.version;
        block.bits = parentJob.block.bits;
        block.prevHash = Buffer.from(header.blockHash, 'hex').reverse();
        const conservativeMtp = Math.max(parentJob.blockData.medianTimePast, header.time);
        const minTime = conservativeMtp + 1;
        block.timestamp = Math.max(minTime, Math.floor(Date.now() / 1000));
        block.merkleRoot = placeholder.getHash(false);
        if (block.weight() > MAX_BLOCK_WEIGHT) { this.ignoreFastHeader(header, 'block_weight_exceeded'); return; }
        const job: IJobTemplate = {
            block,
            merkle_branch: [],
            blockData: {
                id: (this.latestJobTemplateId++).toString(16), creation: Date.now(),
                coinbasevalue: subsidy, height, clearJobs: true,
                minTime, medianTimePast: conservativeMtp, nonCoinbaseWeight: 0, versionRequired: requiredVersion, target,
                networkDifficulty: this.difficultyFromBits(block.bits), source: 'P2P_FAST',
                trigger: 'p2p_fast', peer: header.peer,
            },
        };
        this.fastTipHash = header.blockHash.toLowerCase();
        if (!this.fastStartedAt) {
            this.fastStartedAt = Date.now();
            // Linked headers do not extend the speculation window indefinitely.
            this.fastExpiry = setTimeout(() => this.fallbackToCore(), this.fastTimeoutMs);
        }
        this.previousHash = header.blockHash.toLowerCase();
        this.p2pFastService?.setLocalTip(header.blockHash, parentJob.blockData.height);
        this.publish(job);
        this.p2pFastService?.markFastBlockPublished?.(header.peer);
    }

    private ignoreFastHeader(header: BitcoinP2pHeaderAnnouncement, reason: string): void {
        if (!this.logger.isEnabled('debug')) return;
        this.logger.debug('fast_header_ignored', { reason, peer: header.peer, hash: header.blockHash,
            previous_hash: header.previousBlockHash, height: header.height,
            active_template_id: this.activeTemplate?.blockData.id, active_height: this.activeTemplate?.blockData.height,
            expected_parent: this.activeTemplate ? Buffer.from(this.activeTemplate.block.prevHash).reverse().toString('hex') : undefined,
            nbits: header.bits?.toString(16).padStart(8, '0'), ntime: header.time });
    }

    private clearFast(): void {
        clearTimeout(this.fastExpiry);
        this.fastExpiry = undefined;
        this.fastStartedAt = 0;
        this.fastTipHash = undefined;
    }

    private fallbackToCore(): void {
        if (this.stopped || !this.activeFastTemplate || !this.authoritativeTemplate) return;
        this.logger.warn('fast_job_fallback', { reason: 'core_confirmation_timeout',
            template_id: this.activeFastTemplate.blockData.id, height: this.activeFastTemplate.blockData.height,
            peer: this.activeFastTemplate.blockData.peer, core_height: this.authoritativeTemplate.height,
            elapsed_ms: Date.now() - this.fastStartedAt, timeout_ms: this.fastTimeoutMs });
        for (const template of Object.values(this.blocks)) {
            if (template.blockData.source === 'P2P_FAST') {
                this.rejectedFastParents.add(Buffer.from(template.block.prevHash).reverse().toString('hex'));
                delete this.blocks[template.blockData.id];
            }
        }
        while (this.rejectedFastParents.size > 256) this.rejectedFastParents.delete(this.rejectedFastParents.values().next().value);
        this.previousTemplateFingerprint = undefined;
        this.clearFast();
        const template = this.authoritativeTemplate;
        this.onGbtTemplate({ ...template, submitold: false, refreshSource: 'core_fallback' });
    }

    private blockSubsidy(height: number): number {
        const halvings = Math.floor(height / 210000);
        return halvings >= 64 ? 0 : Math.floor(5000000000 / 2 ** halvings);
    }

    private matchesCompactTarget(target: string, bits: number): boolean {
        const exponent = bits >>> 24;
        const mantissa = bits & 0x007fffff;
        if (!mantissa || (bits & 0x00800000) || exponent > 34) return false;
        const shift = 8 * (exponent - 3);
        const compact = shift >= 0 ? BigInt(mantissa) << BigInt(shift) : BigInt(mantissa) >> BigInt(-shift);
        return compact > 0n && compact < (1n << 256n) && compact === BigInt(`0x${target}`);
    }

    private difficultyFromBits(bits: number): number {
        try { return Number(DIFF_ONE_TARGET) / Number(bitcoinTargetFromBits(bits)); }
        catch { return 0; }
    }

    private publish(template: IJobTemplate) {
        this.previousHash = Buffer.from(template.block.prevHash).reverse().toString('hex');
        this.activeTemplate = template;
        this.blocks[template.blockData.id] = template;
        this.pruneJobs();
        this.availability.next(true);
        this.pendingNotification = { templateId: template.blockData.id,
            clearJobs: template.blockData.clearJobs || (this.pendingNotification?.clearJobs ?? false) };
        if (this.notificationScheduled) return;
        this.notificationScheduled = true;
        // Tip advancement stays synchronous for linked headers in one TCP chunk;
        // only fan-out is deferred and coalesced to the latest public state.
        void Promise.resolve().then(() => {
            this.notificationScheduled = false;
            const pending = this.pendingNotification;
            this.pendingNotification = undefined;
            if (this.stopped || !pending) return;
            const latest = this.blocks[pending.templateId];
            if (!latest) return;
            const notification = pending.clearJobs === latest.blockData.clearJobs ? latest :
                { ...latest, blockData: { ...latest.blockData, clearJobs: pending.clearJobs } };
            const tipHash = this.previousHash;
            this.updates.next(notification);
            this.logger.info('template_published', { source: notification.blockData.trigger || notification.blockData.source,
                template_source: notification.blockData.source, template_id: notification.blockData.id,
                height: notification.blockData.height, previous_hash: tipHash,
                txs: Math.max(0, notification.block.transactions.length - 1), reward_sat: notification.blockData.coinbasevalue,
                nbits: notification.block.bits.toString(16).padStart(8, '0'), clean_jobs: notification.blockData.clearJobs,
                peer: notification.blockData.peer, hash: notification.blockData.clearJobs ? tipHash : undefined });
        });
    }

    private pruneJobs() {
        const cutoff = Date.now() - RETAIN_JOB_MS;
        for (const [id, job] of Object.entries(this.jobs)) if (job.creation < cutoff) delete this.jobs[id];
        for (const [id, template] of Object.entries(this.blocks)) {
            if (template.blockData.creation < cutoff) delete this.blocks[id];
        }
        const activeId = this.activeTemplate?.blockData.id;
        const entries = Object.entries(this.blocks).sort((a, b) =>
            Number(b[0] === activeId) - Number(a[0] === activeId) || b[1].blockData.creation - a[1].blockData.creation);
        for (const [id] of entries.slice(MAX_RETAINED_JOBS)) delete this.blocks[id];
        if (Object.keys(this.jobs).length > MAX_RETAINED_JOBS * 16) {
            const owners = new Map<string, MiningJob[]>();
            for (const job of Object.values(this.jobs)) {
                let list = owners.get(job.ownerId);
                if (!list) { list = []; owners.set(job.ownerId, list); }
                list.push(job);
            }
            for (const list of owners.values()) {
                list.sort((a, b) => b.creation - a.creation);
                for (const job of list.slice(16)) delete this.jobs[job.jobId];
            }
        }
    }

    public getJobTemplateById(id: string): IJobTemplate | null { return this.blocks[id]; }
    public addJob(job: MiningJob) { this.jobs[job.jobId] = job; }
    public getJobById(id: string): MiningJob | undefined { return this.jobs[id]; }
    public getNextId() { return (this.latestJobId++).toString(16); }
    public removeJobsForOwner(owner: string) {
        for (const id of Object.keys(this.jobs)) if (this.jobs[id].ownerId === owner) delete this.jobs[id];
    }
}
