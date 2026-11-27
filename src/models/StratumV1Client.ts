import type { ConfigService } from '@nestjs/config';
import * as bitcoinjs from 'bitcoinjs-lib';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { randomBytes } from 'node:crypto';
import type { Socket } from 'node:net';
import type { Subscription } from 'rxjs';
import type { MinerStatisticsService } from '../ORM/miner-statistics/miner-statistics.service';
import type { ClientStatisticsService } from '../ORM/client-statistics/client-statistics.service';
import type { ClientEntity } from '../ORM/client/client.entity';
import type { ClientService } from '../ORM/client/client.service';
import type { BitcoinBlockSubmitService } from '../services/bitcoin-block-submit.service';
import type { IJobTemplate, StratumV1JobsService } from '../services/stratum-v1-jobs.service';
import { DifficultyUtils } from '../utils/difficulty.utils';
import { type LogFields, PoolLogger } from '../utils/pool-logger';
import { eRequestMethod } from './enums/eRequestMethod';
import type { eStratumErrorCode } from './enums/eStratumErrorCode';
import { MiningJob } from './MiningJob';
import { AuthorizationMessage } from './stratum-messages/AuthorizationMessage';
import { ConfigurationMessage } from './stratum-messages/ConfigurationMessage';
import { MiningSubmitMessage } from './stratum-messages/MiningSubmitMessage';
import { StratumErrorMessage } from './stratum-messages/StratumErrorMessage';
import { SubscriptionMessage } from './stratum-messages/SubscriptionMessage';
import { SuggestDifficulty } from './stratum-messages/SuggestDifficultyMessage';
import { readVarDiffOptions, StratumV1ClientStatistics, type VarDiffOptions } from './StratumV1ClientStatistics';

const MAX_LINE_BYTES = 8192;
const MAX_QUEUE_BYTES = 1024 * 1024;
const MAX_SHARE_KEYS = 65536;
type JobWriteTask = { templateId: string };

export class StratumV1Client {
    private readonly logger = new PoolLogger('stratum');
    private readonly peer: string;
    private readonly connectedAt = Date.now();
    private acceptedShares = 0;
    private rejectedShares = 0;
    private bestShareDifficulty = 0;
    private disconnectReason = 'remote_closed';
    private disconnectError?: string;
    private lastSentJobId?: string;
    private lastSentTemplateId?: string;
    private lastRequestMethod?: string;
    private lastRequestId?: string | number;
    private lastSubmittedJobId?: string;
    private clientSubscription: SubscriptionMessage;
    private clientConfiguration: ConfigurationMessage;
    private versionRollingEnabled = false;
    private advertisedVersionMask = 0;
    private clientAuthorization: AuthorizationMessage;
    private stratumSubscription: Subscription;
    private availabilitySubscription: Subscription;
    private readonly backgroundWork: NodeJS.Timeout[] = [];
    private statistics: StratumV1ClientStatistics;
    private readonly vardiffOptions: VarDiffOptions;
    private readonly extranonce1Bytes: number;
    private readonly extranonce2Bytes: number;
    private stratumInitialized = false;
    private usedSuggestedDifficulty = false;
    private sessionDifficulty: number;
    private pendingDifficulty?: number;
    private entity: ClientEntity;
    private closed = false;
    private destroyPromise: Promise<void>;
    private static readonly activeExtraNonces = new Set<string>();
    private allocatedExtraNonce: string;
    private buffer = Buffer.alloc(0);
    private messages: string[] = [];
    private queuedBytes = 0;
    private drainPromise: Promise<void>;
    private readonly connectionId = randomBytes(16).toString('hex');
    private readonly miningSubmissionHashes = new Set<bigint>();
    private readonly submissionHashesByTemplate = new Map<string, Set<bigint>>();
    private pendingJobWrite?: JobWriteTask;
    private pendingJobClean = false;
    private jobWriteActive = false;
    private jobWrites = Promise.resolve();
    private readonly pendingWrites = new Set<() => void>();
    public extraNonceAndSessionId: string;
    public sessionStart: Date;
    public hashRate = 0;
    get pendingJobWriteCount(): number { return this.pendingJobWrite ? 1 : 0; }

    constructor(
        public readonly socket: Socket,
        private readonly stratumV1JobsService: StratumV1JobsService,
        private readonly blockSubmitter: BitcoinBlockSubmitService,
        private readonly clientService: ClientService,
        private readonly clientStatisticsService: ClientStatisticsService,
        private readonly configService: ConfigService,
        private readonly minerStatisticsService: MinerStatisticsService,
    ) {
        const host = socket.remoteAddress;
        this.peer = host ? `${host.includes(':') ? `[${host}]` : host}:${socket.remotePort ?? 0}` : 'unknown';
        this.vardiffOptions = readVarDiffOptions(configService);
        this.extranonce1Bytes = readExtranonceByteLength(configService, 'EXTRANONCE1_BYTES', 8);
        this.extranonce2Bytes = readExtranonceByteLength(configService, 'EXTRANONCE2_BYTES', 4);
        this.sessionDifficulty = this.vardiffOptions.defaultDifficulty;
        this.socket.on('data', data => this.receive(Buffer.isBuffer(data) ? data : Buffer.from(data)));
        this.socket.once('close', () => this.stopConnectionWork());
        this.availabilitySubscription = this.stratumV1JobsService.availability$?.subscribe(available => {
            if (!available) this.disconnect('work_unavailable');
        });
        if (this.closed) this.availabilitySubscription?.unsubscribe();
    }

    private receive(data: Buffer) {
        if (this.closed) return;
        if (this.buffer.length + data.length + this.queuedBytes > MAX_QUEUE_BYTES) {
            this.disconnect('receive_queue_limit');
            return;
        }
        const input = this.buffer.length ? Buffer.concat([this.buffer, data]) : data;
        let start = 0;
        let end: number;
        while (true) {
            end = input.indexOf(10, start);
            if (end === -1) break;
            if (end - start > MAX_LINE_BYTES) { this.disconnect('message_too_large'); return; }
            if (end > start) {
                const message = input.subarray(start, end).toString('utf8');
                this.messages.push(message);
                this.queuedBytes += Buffer.byteLength(message);
            }
            start = end + 1;
        }
        // Copy only the incomplete line; do not retain an entire large socket chunk.
        this.buffer = Buffer.from(input.subarray(start));
        if (this.buffer.length > MAX_LINE_BYTES) { this.disconnect('message_too_large'); return; }
        if (this.queuedBytes > 65536) this.socket.pause();
        void this.drain();
    }

    private drain(): Promise<void> {
        if (this.drainPromise) return this.drainPromise;
        if (!this.messages.length || this.closed || this.socket.destroyed) return Promise.resolve();
        // Assign ownership before the drain can finish, including a close before its first request.
        this.drainPromise = Promise.resolve().then(async () => {
            try {
                while (this.messages.length && !this.closed && !this.socket.destroyed) {
                    const message = this.messages.shift();
                    this.queuedBytes -= Buffer.byteLength(message);
                    await this.handleMessage(message);
                    if (!this.closed && this.queuedBytes < 32768) this.socket.resume();
                }
            } catch (error) {
                this.logger.error('request_failed', { ...this.logContext(), method: this.lastRequestMethod,
                    request_id: this.lastRequestId, job_id: this.lastSubmittedJobId, error: error.message });
                this.disconnect('request_failed', error.message);
            } finally {
                this.drainPromise = undefined;
                if (this.messages.length && !this.closed && !this.socket.destroyed) void this.drain();
            }
        });
        return this.drainPromise;
    }

    public destroy(): Promise<void> {
        if (!this.destroyPromise) this.destroyPromise = this.cleanup();
        return this.destroyPromise;
    }

    private stopConnectionWork() {
        if (this.closed) return;
        this.closed = true;
        this.logger.info('miner_disconnected', { ...this.logContext(), reason: this.disconnectReason,
            error: this.disconnectError, subscribed: !!this.clientSubscription, authorized: this.stratumInitialized,
            duration_ms: Date.now() - this.connectedAt, shares: this.acceptedShares, rejected: this.rejectedShares,
            best_diff: this.bestShareDifficulty, last_job_id: this.lastSentJobId, last_template_id: this.lastSentTemplateId });
        this.stratumSubscription?.unsubscribe();
        this.availabilitySubscription?.unsubscribe();
        this.backgroundWork.forEach(clearInterval);
        this.backgroundWork.length = 0;
        this.pendingJobWrite = undefined;
        this.pendingJobClean = false;
        this.pendingDifficulty = undefined;
        for (const cancel of this.pendingWrites) cancel();
        this.messages = [];
        this.queuedBytes = 0;
        this.buffer = Buffer.alloc(0);
        this.stratumV1JobsService.removeJobsForOwner(this.connectionId);
    }

    public noteDisconnect(reason: string, error?: string): void {
        if (!this.closed) { this.disconnectReason = reason; this.disconnectError = error; }
    }

    public disconnect(reason = 'server_disconnect', error?: string) {
        this.noteDisconnect(reason, error);
        this.stopConnectionWork();
        this.socket.destroy();
    }

    private async cleanup() {
        this.stopConnectionWork();
        await this.drainPromise;
        await this.jobWrites;
        this.miningSubmissionHashes.clear();
        this.submissionHashesByTemplate.clear();
        StratumV1Client.activeExtraNonces.delete(this.allocatedExtraNonce);
        this.stratumV1JobsService.removeJobsForOwner(this.connectionId);
        if (this.entity) {
            await this.statistics.flush(this.entity);
            await this.clientService.delete(this.extraNonceAndSessionId);
        }
    }

    private logContext(): LogFields {
        return { peer: this.peer, connection_id: this.connectionId, en1: this.extraNonceAndSessionId,
            ua: this.clientSubscription?.userAgent, address: this.clientAuthorization?.address,
            worker: this.clientAuthorization?.worker };
    }

    private shareContext(submission: Partial<MiningSubmitMessage>, job?: MiningJob, template?: IJobTemplate): LogFields {
        return { ...this.logContext(), request_id: submission.id, job_id: submission.jobId,
            template_id: job?.jobTemplateId, source: template?.blockData.trigger || template?.blockData.source,
            template_source: template?.blockData.source, source_peer: template?.blockData.peer, height: template?.blockData.height,
            job_age_ms: job ? Date.now() - job.creation : undefined,
            assigned_diff: job?.difficulty, effective_version_mask: job?.versionRollingMask.toString(16).padStart(8, '0'),
            en2: submission.extraNonce2, en2_hex_length: submission.extraNonce2?.length,
            expected_en2_bytes: this.extranonce2Bytes, ntime: submission.ntime, nonce: submission.nonce,
            version_bits: submission.versionMask };
    }

    /** Log only scalar submit fields, including malformed requests; never serialize raw params/passwords. */
    private submittedFields(request: { id: string | number; params: unknown[] }): Partial<MiningSubmitMessage> {
        const field = (index: number) => typeof request.params[index] === 'string' ? request.params[index] as string : undefined;
        return { id: request.id, jobId: field(1), extraNonce2: field(2), ntime: field(3), nonce: field(4), versionMask: field(5) };
    }

    private rejectShare(submission: Partial<MiningSubmitMessage>, code: eStratumErrorCode, reason: string,
        message: string, job?: MiningJob, template?: IJobTemplate, details: LogFields = {}) {
        if (!job && submission.jobId) {
            const known = this.stratumV1JobsService.getJobById(submission.jobId);
            if (known?.ownerId === this.connectionId && known.payoutAddress === this.clientAuthorization?.address) {
                job = known;
                template = this.stratumV1JobsService.getJobTemplateById(known.jobTemplateId);
            }
        }
        this.rejectedShares++;
        this.logger.warnThrottled('share_rejected', reason, () => ({ reason, code, ...this.shareContext(submission, job, template),
            subscribed: !!this.clientSubscription, authorized: this.stratumInitialized,
            last_job_id: this.lastSentJobId, last_template_id: this.lastSentTemplateId, ...details }));
        return this.error(submission.id, code, message, false);
    }

    private async error(id: string | number, code: eStratumErrorCode, message: string, log = true) {
        if (log) this.logger.warn('request_rejected', { ...this.logContext(), request_id: id,
            method: this.lastRequestMethod, code, reason: message });
        await this.write(new StratumErrorMessage(id, code, message).response());
        return false;
    }

    private async handleMessage(message: string) {
        this.lastRequestMethod = undefined;
        this.lastRequestId = undefined;
        this.lastSubmittedJobId = undefined;
        const request = JSON.parse(message);
        if (!request || typeof request !== 'object' || Array.isArray(request) ||
            !Array.isArray(request.params) ||
            !['number', 'string'].includes(typeof request.id)) {
            this.disconnect('invalid_request_envelope');
            return;
        }
        this.lastRequestMethod = typeof request.method === 'string' ? request.method : undefined;
        this.lastRequestId = request.id;
        if (request.method === eRequestMethod.SUBMIT) this.lastSubmittedJobId = this.submittedFields(request).jobId;
        let model: SubscriptionMessage | ConfigurationMessage | AuthorizationMessage | SuggestDifficulty | MiningSubmitMessage;
        switch (request.method) {
            case eRequestMethod.SUBSCRIBE:
                if (this.stratumInitialized) return this.error(request.id, 20, 'Already initialized');
                model = plainToInstance(SubscriptionMessage, request);
                break;
            case eRequestMethod.CONFIGURE:
                if (this.stratumInitialized) return this.error(request.id, 20, 'Configure before authorization');
                model = plainToInstance(ConfigurationMessage, request);
                break;
            case eRequestMethod.AUTHORIZE:
                if (this.stratumInitialized) return this.error(request.id, 20, 'Already authorized');
                model = plainToInstance(AuthorizationMessage, request);
                break;
            case eRequestMethod.SUGGEST_DIFFICULTY:
                if (this.usedSuggestedDifficulty || this.stratumInitialized) return;
                model = plainToInstance(SuggestDifficulty, request);
                break;
            case eRequestMethod.SUBMIT:
                if (!this.stratumInitialized) return this.rejectShare(this.submittedFields(request), 25,
                    this.clientSubscription ? 'unauthorized' : 'not_subscribed', 'Subscribe and authorize first');
                model = plainToInstance(MiningSubmitMessage, request);
                break;
            default:
                return this.error(request.id, 20, 'Unsupported method');
        }
        const validationErrors = await validate(model, { whitelist: true });
        if (validationErrors.length) {
            if (model instanceof MiningSubmitMessage) return this.rejectShare(this.submittedFields(request), 20,
                'invalid_parameters', 'Invalid request parameters', undefined, undefined,
                { invalid_fields: validationErrors.map(error => error.property).join(',') });
            return this.error(request.id, 20, 'Invalid request parameters');
        }
        if (this.closed || this.socket.destroyed) return;
        if (model instanceof SubscriptionMessage) {
            this.clientSubscription = model;
            if (!this.sessionStart) {
                this.sessionStart = new Date();
                this.allocatedExtraNonce = this.allocateExtraNonce();
                this.extraNonceAndSessionId = this.allocatedExtraNonce;
                this.statistics = new StratumV1ClientStatistics(this.clientStatisticsService, this.vardiffOptions);
            }
            const written = await this.write(`${JSON.stringify(model.response(this.extraNonceAndSessionId, this.extranonce2Bytes))}\n`);
            if (written) this.logger.info('miner_subscribed', { ...this.logContext(), difficulty: this.sessionDifficulty,
                extranonce1_bytes: this.extranonce1Bytes, extranonce2_bytes: this.extranonce2Bytes });
        } else if (model instanceof ConfigurationMessage) {
            this.clientConfiguration = model;
            this.advertisedVersionMask = (model.negotiatedMask &
                ~(this.stratumV1JobsService.currentVersionRequired || 0)) >>> 0;
            this.versionRollingEnabled = this.advertisedVersionMask !== 0;
            const written = await this.write(`${JSON.stringify(model.response(this.advertisedVersionMask))}\n`);
            if (written) this.logger.info('version_rolling_negotiated', { ...this.logContext(), enabled: this.versionRollingEnabled,
                effective_version_mask: this.advertisedVersionMask.toString(16).padStart(8, '0') });
        } else if (model instanceof AuthorizationMessage) {
            this.clientAuthorization = model;
            const written = await this.write(`${JSON.stringify(model.response())}\n`);
            if (written) this.logger.info('miner_authorized', this.logContext());
        } else if (model instanceof SuggestDifficulty) {
            this.sessionDifficulty = Math.max(this.vardiffOptions.min,
                Math.min(this.vardiffOptions.max, model.suggestedDifficulty));
            this.usedSuggestedDifficulty = true;
            const written = await this.write(`${JSON.stringify(model.response(this.sessionDifficulty))}\n`);
            if (written) this.logger.info('difficulty_suggested', { ...this.logContext(), requested_diff: model.suggestedDifficulty,
                assigned_diff: this.sessionDifficulty });
        } else if (model instanceof MiningSubmitMessage) {
            if (await this.handleMiningSubmission(model)) {
                await this.write(`${JSON.stringify(model.response())}\n`);
            }
        }
        if (this.clientSubscription && this.clientAuthorization && !this.stratumInitialized) {
            await this.initStratum();
        }
    }

    private async initStratum() {
        if (this.closed || this.socket.destroyed) return;
        this.stratumInitialized = true;
        if (!this.usedSuggestedDifficulty) {
            if (this.clientSubscription.userAgent === 'cpuminer') {
                this.sessionDifficulty = Math.max(this.vardiffOptions.min,
                    Math.min(this.vardiffOptions.max, 0.1));
            }
            if (!await this.write(`${JSON.stringify(new SuggestDifficulty().response(this.sessionDifficulty))}\n`)) return;
        }
        this.stratumSubscription = this.stratumV1JobsService.newMiningJob$.subscribe({
            next: template => this.enqueueJobWrite({ templateId: template.blockData.id }, template.blockData.clearJobs),
            error: error => { this.logger.error('job_stream_failed', { ...this.logContext(), error: error.message });
                this.disconnect('job_stream_failed', error.message); },
        });
        if (this.closed) { this.stratumSubscription.unsubscribe(); return; }
        const checkIntervalMs = Math.max(1000, Math.min(15000,
            this.vardiffOptions.retargetIntervalSeconds * 250));
        this.backgroundWork.push(setInterval(() => this.checkDifficulty(), checkIntervalMs));
    }

    private enqueueJobWrite(task: JobWriteTask, clearJobs = false) {
        if (this.closed || this.socket.destroyed) return;
        // One latest pending template, separate from the active protocol batch.
        // Merge invalidation even when an intermediate clean job is superseded.
        if (this.pendingJobWrite) this.logger.debug('job_notification_coalesced', { ...this.logContext(),
            superseded_template_id: this.pendingJobWrite.templateId, template_id: task.templateId,
            clean_jobs: this.pendingJobClean || clearJobs });
        this.pendingJobWrite = task;
        this.pendingJobClean ||= clearJobs;
        if (this.jobWriteActive) return;
        this.jobWriteActive = true;
        this.jobWrites = Promise.resolve().then(async () => {
            try {
                while (this.pendingJobWrite && !this.closed && !this.socket.destroyed) {
                    const next = this.pendingJobWrite;
                    this.pendingJobWrite = undefined;
                    const template = this.stratumV1JobsService.getJobTemplateById(next.templateId);
                    if (!template) continue;
                    const clean = this.pendingJobClean;
                    this.pendingJobClean = false;
                    if (!await this.sendNewMiningJob(template, clean) && !this.closed) this.pendingJobClean = true;
                }
            } catch (error) {
                this.logger.error('job_dispatch_failed', { ...this.logContext(), error: error.message });
                this.disconnect('job_dispatch_failed', error.message);
            } finally {
                this.jobWriteActive = false;
            }
        });
    }

    private async sendNewMiningJob(template: IJobTemplate, clearJobs = template.blockData.clearJobs): Promise<boolean> {
        if (this.closed || this.socket.destroyed || !this.stratumV1JobsService.getJobTemplateById(template.blockData.id)) return false;
        this.pruneSubmissionHashes();
        const networks = { mainnet: bitcoinjs.networks.bitcoin, bitcoin: bitcoinjs.networks.bitcoin, testnet: bitcoinjs.networks.testnet, regtest: bitcoinjs.networks.regtest };
        const network = networks[this.configService.get('NETWORK') || 'mainnet'];
        if (!network) throw new Error('Invalid network configuration');
        const difficulty = this.pendingDifficulty ?? this.sessionDifficulty;
        const job = new MiningJob(this.configService, network, this.stratumV1JobsService.getNextId(),
            this.clientAuthorization.address, template, this.connectionId, difficulty,
            this.versionRollingEnabled ? this.clientConfiguration.negotiatedMask : 0,
            this.extranonce1Bytes, this.extranonce2Bytes);
        // A retarget takes effect only with a newly published public template.
        // Old MiningJob assignments keep their original difficulty unchanged.
        if (difficulty !== this.sessionDifficulty) {
            if (!await this.write(`${JSON.stringify(new SuggestDifficulty().response(difficulty))}\n`)) return false;
            if (this.logger.isEnabled('debug')) this.logger.debug('difficulty_changed', { ...this.logContext(), previous_diff: this.sessionDifficulty,
                assigned_diff: difficulty, job_id: job.jobId, template_id: job.jobTemplateId });
            this.sessionDifficulty = difficulty;
            this.pendingDifficulty = undefined;
            this.statistics.resetVardiffWindow();
        }
        if (this.versionRollingEnabled && job.versionRollingMask !== this.advertisedVersionMask) {
            // BIP310 makes the new mask immediately valid for this connection.
            // Retire work built under the previous mask so old submissions cannot
            // be reconstructed differently by the miner and the server.
            this.stratumV1JobsService.removeJobsForOwner(this.connectionId);
            if (!await this.write(`${JSON.stringify({ id: null, method: 'mining.set_version_mask',
                params: [job.versionRollingMask.toString(16).padStart(8, '0')] })}\n`)) return false;
            this.advertisedVersionMask = job.versionRollingMask;
            this.logger.info('version_mask_changed', { ...this.logContext(),
                effective_version_mask: job.versionRollingMask.toString(16).padStart(8, '0'),
                job_id: job.jobId, template_id: job.jobTemplateId });
            clearJobs = true;
        }
        if (this.closed || this.socket.destroyed || !this.stratumV1JobsService.getJobTemplateById(template.blockData.id)) return false;
        this.stratumV1JobsService.addJob(job);
        const written = await this.write(job.response(template, clearJobs));
        if (written) {
            this.lastSentJobId = job.jobId;
            this.lastSentTemplateId = job.jobTemplateId;
            // At info level, retain correlation IDs without allocating/formatting a per-miner log record.
            if (this.logger.isEnabled('debug')) this.logger.debug('job_sent', { ...this.logContext(),
                job_id: job.jobId, template_id: job.jobTemplateId,
                source: template.blockData.trigger || template.blockData.source, template_source: template.blockData.source,
                source_peer: template.blockData.peer, height: template.blockData.height,
                clean_jobs: clearJobs, assigned_diff: job.difficulty,
                effective_version_mask: job.versionRollingMask.toString(16).padStart(8, '0'),
                template_age_ms: Date.now() - template.blockData.creation });
        } else this.logger.warn('job_send_failed', { ...this.logContext(), job_id: job.jobId,
            template_id: job.jobTemplateId, source: template.blockData.trigger || template.blockData.source,
            height: template.blockData.height, reason: this.disconnectReason });
        return written;
    }

    private async handleMiningSubmission(submission: MiningSubmitMessage) {
        if (!submission.extraNonce2 || submission.extraNonce2.length !== this.extranonce2Bytes * 2 ||
            !/^[0-9a-f]+$/i.test(submission.extraNonce2)) {
            return this.rejectShare(submission, 20, 'invalid_extranonce2', 'Invalid extranonce2 length');
        }
        const job = this.stratumV1JobsService.getJobById(submission.jobId);
        if (!job || job.ownerId !== this.connectionId || job.payoutAddress !== this.clientAuthorization.address) {
            return this.rejectShare(submission, 21, job ? 'job_owner_mismatch' : 'stale_job', 'Job not found');
        }
        const template = this.stratumV1JobsService.getJobTemplateById(job.jobTemplateId);
        if (!template) return this.rejectShare(submission, 21, 'job_expired', 'Job expired', job);
        const versionBits = parseInt(submission.versionMask, 16);
        if ((versionBits & ~job.versionRollingMask) !== 0) {
            return this.rejectShare(submission, 20, 'version_mask_mismatch', 'Version bits outside negotiated mask', job, template);
        }
        const timestamp = parseInt(submission.ntime, 16);
        if (timestamp < (template.blockData.minTime || 0) || timestamp > Math.floor(Date.now() / 1000) + 7200) {
            return this.rejectShare(submission, 20, 'invalid_ntime', 'Invalid block time', job, template,
                { min_time: template.blockData.minTime, max_time: Math.floor(Date.now() / 1000) + 7200, submitted_time: timestamp });
        }
        const header = job.buildHeader(template, versionBits, parseInt(submission.nonce, 16),
            this.extraNonceAndSessionId, submission.extraNonce2, timestamp);
        const { submissionDifficulty, hashValue } = DifficultyUtils.calculateDifficulty(header);
        const isBlockCandidate = DifficultyUtils.meetsTarget(hashValue, template.block.bits);
        if (!isBlockCandidate && submissionDifficulty < job.difficulty) {
            return this.rejectShare(submission, 23, 'low_difficulty', 'Difficulty too low', job, template,
                shareResultFields(submissionDifficulty, hashValue, isBlockCandidate));
        }
        const key = hashValue;
        if (this.miningSubmissionHashes.has(key)) return this.rejectShare(submission, 22, 'duplicate_share',
            'Duplicate share', job, template, shareResultFields(submissionDifficulty, hashValue, isBlockCandidate));
        if (this.miningSubmissionHashes.size >= MAX_SHARE_KEYS && !isBlockCandidate) {
            this.pruneSubmissionHashes();
            if (this.miningSubmissionHashes.size >= MAX_SHARE_KEYS) { this.disconnect('share_history_limit'); return false; }
        }
        this.miningSubmissionHashes.add(key);
        let hashes = this.submissionHashesByTemplate.get(job.jobTemplateId);
        if (!hashes) { hashes = new Set<bigint>(); this.submissionHashesByTemplate.set(job.jobTemplateId, hashes); }
        hashes.add(key);
        // Check consensus target exactly, independently of the assigned share difficulty.
        if (isBlockCandidate) {
            const candidate = job.buildBlock(template, header, this.extraNonceAndSessionId, submission.extraNonce2);
            const blockData = candidate.toHex(false);
            this.logger.info('block_candidate_found', { ...this.shareContext(submission, job, template),
                ...shareResultFields(submissionDifficulty, hashValue, isBlockCandidate),
                hash: hashValue.toString(16).padStart(64, '0'), block_bytes: blockData.length / 2 });
            try {
                await this.blockSubmitter.submit({ height: template.blockData.height,
                    minerAddress: this.clientAuthorization.address, worker: this.clientAuthorization.worker,
                    sessionId: this.extraNonceAndSessionId, blockData });
            } catch (error) {
                this.logger.error('block_enqueue_failed', { ...this.shareContext(submission, job, template),
                    hash: hashValue.toString(16).padStart(64, '0'), error: error.message });
                // A failed enqueue never owns the solution; a miner may safely retry it.
                this.miningSubmissionHashes.delete(key);
                hashes.delete(key);
                if (!hashes.size) this.submissionHashesByTemplate.delete(job.jobTemplateId);
                throw error;
            }
        }
        if (submissionDifficulty < job.difficulty) return this.rejectShare(submission, 23, 'low_difficulty',
            'Difficulty too low', job, template, shareResultFields(submissionDifficulty, hashValue, isBlockCandidate));
        if (!this.entity) {
            this.entity = await this.clientService.insert({ sessionId: this.extraNonceAndSessionId,
                address: this.clientAuthorization.address, clientName: this.clientAuthorization.worker,
                userAgent: this.clientSubscription.userAgent, startTime: this.sessionStart, bestDifficulty: 0 });
        }
        if (this.closed) return false;
        await this.statistics.addShares(this.entity, job.difficulty);
        this.hashRate = this.statistics.hashRate;
        const now = Date.now();
        if (!this.entity.updatedAt || now - this.entity.updatedAt.getTime() > 60000) {
            const updatedAt = new Date(now);
            await this.clientService.heartbeat(this.entity.address, this.entity.clientName,
                this.entity.sessionId, this.hashRate, updatedAt);
            this.entity.updatedAt = updatedAt;
        }
        if (submissionDifficulty > this.entity.bestDifficulty) {
            await this.clientService.updateBestDifficulty(this.extraNonceAndSessionId, submissionDifficulty);
            this.entity.bestDifficulty = submissionDifficulty;
            const statistics = await this.minerStatisticsService.getStatistics(this.clientAuthorization.address, true);
            if (submissionDifficulty > (statistics?.bestDifficulty || 0)) {
                await this.minerStatisticsService.updateBestDifficulty(this.clientAuthorization.address,
                    submissionDifficulty, this.entity.userAgent);
            }
        }
        this.acceptedShares++;
        this.bestShareDifficulty = Math.max(this.bestShareDifficulty, submissionDifficulty);
        if (this.logger.isEnabled('debug')) this.logger.debug('share_accepted', {
            ...this.shareContext(submission, job, template),
            ...shareResultFields(submissionDifficulty, hashValue, isBlockCandidate), shares: this.acceptedShares });
        return true;
    }

    private pruneSubmissionHashes() {
        for (const [templateId, hashes] of this.submissionHashesByTemplate) {
            if (this.stratumV1JobsService.getJobTemplateById(templateId)) continue;
            for (const hash of hashes) this.miningSubmissionHashes.delete(hash);
            this.submissionHashesByTemplate.delete(templateId);
        }
    }

    private allocateExtraNonce(): string {
        const capacity = 1n << BigInt(this.extranonce1Bytes * 8);
        if (BigInt(StratumV1Client.activeExtraNonces.size) >= capacity) {
            throw new Error(`No extranonce1 values remain for EXTRANONCE1_BYTES=${this.extranonce1Bytes}`);
        }
        for (let attempt = 0; attempt < 1024; attempt++) {
            const candidate = randomBytes(this.extranonce1Bytes).toString('hex');
            if (StratumV1Client.activeExtraNonces.has(candidate)) continue;
            StratumV1Client.activeExtraNonces.add(candidate);
            return candidate;
        }
        if (this.extranonce1Bytes <= 2) {
            for (let value = 0; value < Number(capacity); value++) {
                const candidate = value.toString(16).padStart(this.extranonce1Bytes * 2, '0');
                if (StratumV1Client.activeExtraNonces.has(candidate)) continue;
                StratumV1Client.activeExtraNonces.add(candidate);
                return candidate;
            }
        }
        throw new Error('Could not allocate a unique extranonce1 value; increase EXTRANONCE1_BYTES');
    }

    private checkDifficulty() {
        if (this.closed || this.socket.destroyed || this.pendingDifficulty !== undefined) return;
        const target = this.statistics.getSuggestedDifficulty(this.sessionDifficulty);
        if (!target || target === this.sessionDifficulty) return;
        this.pendingDifficulty = target;
        this.logger.debug('difficulty_pending', { ...this.logContext(), current_diff: this.sessionDifficulty,
            pending_diff: target, applies_on: 'next_template' });
    }

    private async write(message: string): Promise<boolean> {
        if (this.closed || this.socket.destroyed || this.socket.writableEnded || this.socket.writableLength > 65536) {
            this.disconnect(this.socket.writableLength > 65536 ? 'write_backpressure' : 'socket_not_writable');
            return false;
        }
        return new Promise(resolve => {
            let settled = false;
            const finish = (success: boolean) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                this.pendingWrites.delete(cancel);
                resolve(success);
            };
            const cancel = () => finish(false);
            const timeout = setTimeout(() => this.disconnect('write_timeout'), 10000);
            this.pendingWrites.add(cancel);
            try {
                this.socket.write(message, error => {
                    if (error) this.disconnect('write_error', error.message);
                    finish(!error && !this.closed && !this.socket.destroyed);
                });
            } catch (error) {
                this.disconnect('write_error', error instanceof Error ? error.message : String(error));
            }
        });
    }
}

function shareResultFields(actualDiff: number, hash: bigint, isBlockCandidate: boolean): LogFields {
    return { actual_diff: actualDiff, share_hash: hash.toString(16).padStart(64, '0'), block_candidate: isBlockCandidate };
}

function readExtranonceByteLength(config: ConfigService, name: string, fallback: number): number {
    const raw = config.get<string | number>(name);
    if (raw === undefined || raw === null || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1 || value > 8) {
        throw new Error(`${name} must be an integer between 1 and 8`);
    }
    return value;
}
