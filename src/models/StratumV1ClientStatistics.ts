import type { ClientStatisticsService } from '../ORM/client-statistics/client-statistics.service';
import type { ClientEntity } from '../ORM/client/client.entity';

const MIN_DIFF = 0.00001;

export interface VarDiffOptions {
    min: number;
    max: number;
    defaultDifficulty: number;
    targetSharesPerMinute: number;
    retargetIntervalSeconds: number;
    retargetShareBurst: number;
    variancePercent: number;
    retargetSmoothing: number;
    maxStepUp: number;
    maxStepUpBurst: number;
    maxStepDown: number;
}

const DEFAULT_VARDIFF_OPTIONS: VarDiffOptions = {
    min: MIN_DIFF,
    max: 1e12,
    defaultDifficulty: 16384,
    targetSharesPerMinute: 6,
    retargetIntervalSeconds: 30,
    retargetShareBurst: 8,
    variancePercent: 30,
    retargetSmoothing: 0.25,
    maxStepUp: 2,
    maxStepUpBurst: 32,
    maxStepDown: 0.5,
};

/** Read and bound env-backed settings so bad values never produce invalid share targets. */
export function readVarDiffOptions(config: { get(key: string): unknown }): VarDiffOptions {
    const read = (key: string, fallback: number) => {
        const raw = config.get(key);
        if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
        const value = Number(raw);
        return Number.isFinite(value) ? value : fallback;
    };
    const min = Math.max(MIN_DIFF, Math.min(1e12, read('DIFFICULTY_MIN', DEFAULT_VARDIFF_OPTIONS.min)));
    const max = Math.max(min, Math.min(1e12, read('DIFFICULTY_MAX', DEFAULT_VARDIFF_OPTIONS.max)));
    const targetSharesPerMinute = Math.max(0.05, Math.min(1200,
        read('DIFFICULTY_TARGET_SHARES_PER_MINUTE', DEFAULT_VARDIFF_OPTIONS.targetSharesPerMinute)));
    const maxStepUp = Math.max(1.1, Math.min(100, read('DIFFICULTY_MAX_STEP_UP', DEFAULT_VARDIFF_OPTIONS.maxStepUp)));
    return {
        min,
        max,
        defaultDifficulty: Math.max(min, Math.min(max,
            read('DIFFICULTY_DEFAULT', DEFAULT_VARDIFF_OPTIONS.defaultDifficulty))),
        targetSharesPerMinute,
        retargetIntervalSeconds: Math.max(1, Math.min(86400,
            read('DIFFICULTY_RETARGET_INTERVAL_SECONDS', DEFAULT_VARDIFF_OPTIONS.retargetIntervalSeconds))),
        retargetShareBurst: Math.max(2, Math.min(10000,
            Math.floor(read('DIFFICULTY_RETARGET_SHARE_BURST', DEFAULT_VARDIFF_OPTIONS.retargetShareBurst)))),
        variancePercent: Math.max(0, Math.min(90,
            read('DIFFICULTY_VARIANCE_PERCENT', DEFAULT_VARDIFF_OPTIONS.variancePercent))),
        retargetSmoothing: Math.max(0.05, Math.min(1,
            read('DIFFICULTY_RETARGET_SMOOTHING', DEFAULT_VARDIFF_OPTIONS.retargetSmoothing))),
        maxStepUp,
        maxStepUpBurst: Math.max(maxStepUp, Math.min(1000,
            read('DIFFICULTY_MAX_STEP_UP_BURST', DEFAULT_VARDIFF_OPTIONS.maxStepUpBurst))),
        maxStepDown: Math.max(0.05, Math.min(0.95,
            read('DIFFICULTY_MAX_STEP_DOWN', DEFAULT_VARDIFF_OPTIONS.maxStepDown))),
    };
}

export class StratumV1ClientStatistics {

    private shares: number = 0;
    private acceptedCount: number = 0;

    private currentTimeSlot: number = null;
    private lastSave: number = null;
	
	public hashRate = 0;

    private previousTimeSlotTime: number;
    private currentTimeSlotTime: number;

    private previousShares: number = 0;
    private vardiffWindowStartedAt = Date.now();
    private vardiffWindowShares = 0;
    private vardiffWindowWork = 0;
    private smoothedDifficultyRatio = 1;

    constructor(
        private readonly clientStatisticsService: ClientStatisticsService,
        private readonly vardiff: VarDiffOptions = DEFAULT_VARDIFF_OPTIONS,
    ) {
    }


    // Persist at bucket changes or after a minute; keep the other accepted shares in memory.
    public async addShares(client: ClientEntity, targetDifficulty: number) {

        // 10 min
        const coeff = 1000 * 60 * 10;
        const now = Date.now();
        const timeSlot = Math.floor(now / coeff) * coeff;

        this.vardiffWindowShares++;
        this.vardiffWindowWork += targetDifficulty;


        if (this.currentTimeSlot == null) {
            // First record, insert it
			this.previousTimeSlotTime = Date.now();
            this.currentTimeSlotTime = Date.now();
            this.currentTimeSlot = timeSlot;
            this.shares += targetDifficulty;
            this.acceptedCount++;
            await this.clientStatisticsService.insert({
                time: this.currentTimeSlot,
                shares: this.shares,
                acceptedCount: this.acceptedCount,
                address: client.address,
                clientName: client.clientName,
                sessionId: client.sessionId
            });
            this.lastSave = Date.now();
        } else if (this.currentTimeSlot !== timeSlot) {
            // Transitioning to a new time slot,
            // First update the old time slot with the latest data
            await this.clientStatisticsService.update({
                time: this.currentTimeSlot,
                shares: this.shares,
                acceptedCount: this.acceptedCount,
                address: client.address,
                clientName: client.clientName,
                sessionId: client.sessionId
            });
			 this.previousShares = this.shares;
            this.previousTimeSlotTime = this.currentTimeSlotTime;
            this.currentTimeSlotTime = Date.now();
            // Set the new time slot and add incoming shares then insert it
            this.currentTimeSlot = timeSlot;
            this.shares = targetDifficulty;
            this.acceptedCount = 1
            await this.clientStatisticsService.insert({
                time: this.currentTimeSlot,
                shares: this.shares,
                acceptedCount: this.acceptedCount,
                address: client.address,
                clientName: client.clientName,
                sessionId: client.sessionId
            });
            this.lastSave = Date.now();
        } else if ((now - 60 * 1000) > this.lastSave) {
            // If we haven't saved for a minute, update the table
            this.shares += targetDifficulty;
            this.acceptedCount++;
            await this.clientStatisticsService.update({
                time: this.currentTimeSlot,
                shares: this.shares,
                acceptedCount: this.acceptedCount,
                address: client.address,
                clientName: client.clientName,
                sessionId: client.sessionId
            });
            this.lastSave = Date.now();
        } else {
            // Accept the shares if none of the prior conditions are met,
            // saving to memory for storing later
            this.shares += targetDifficulty;
            this.acceptedCount++;
        }
        const elapsedSeconds = Math.max(1, now - this.previousTimeSlotTime) / 1000;
        this.hashRate = ((this.previousShares + this.shares) * 4294967296) / elapsedSeconds;
    }


    public getSuggestedDifficulty(clientDifficulty: number, now = Date.now()): number {
        if (!Number.isFinite(clientDifficulty) || clientDifficulty <= 0) return null;
        const elapsed = Math.max(0.05, (now - this.vardiffWindowStartedAt) / 1000);
        const burst = elapsed < this.vardiff.retargetIntervalSeconds &&
            this.vardiffWindowShares >= this.vardiff.retargetShareBurst;
        if (!burst && elapsed < this.vardiff.retargetIntervalSeconds) return null;

        let nextDifficulty: number;
        if (this.vardiffWindowShares === 0 || this.vardiffWindowWork <= 0) {
            // A silent miner gets one bounded reduction per completed retarget window.
            nextDifficulty = clientDifficulty * this.vardiff.maxStepDown;
        } else {
            const targetSecondsPerShare = 60 / this.vardiff.targetSharesPerMinute;
            const idealDifficulty = this.vardiffWindowWork * targetSecondsPerShare / elapsed;
            const ratio = idealDifficulty / clientDifficulty;
            const variance = this.vardiff.variancePercent / 100;
            const lowerRatio = 1 / (1 + variance);
            const upperRatio = 1 / Math.max(0.1, 1 - variance);

            if (burst) {
                // Early windows only raise difficulty; downward moves wait for a full window.
                if (ratio <= upperRatio) return null;
                nextDifficulty = clientDifficulty * Math.min(ratio, this.vardiff.maxStepUpBurst);
            } else {
                this.smoothedDifficultyRatio += this.vardiff.retargetSmoothing *
                    (ratio - this.smoothedDifficultyRatio);
                if (this.smoothedDifficultyRatio >= lowerRatio && this.smoothedDifficultyRatio <= upperRatio) {
                    this.resetVardiffWindow(now);
                    return null;
                }
                nextDifficulty = clientDifficulty * Math.max(this.vardiff.maxStepDown,
                    Math.min(this.vardiff.maxStepUp, this.smoothedDifficultyRatio));
            }
        }

        nextDifficulty = Math.max(this.vardiff.min, Math.min(this.vardiff.max, nextDifficulty));
        if (!Number.isFinite(nextDifficulty) || Math.abs(nextDifficulty - clientDifficulty) /
            Math.max(clientDifficulty, MIN_DIFF) < 1e-9) {
            this.resetVardiffWindow(now);
            return null;
        }

        this.resetVardiffWindow(now);
        this.smoothedDifficultyRatio = 1;
        return nextDifficulty;
    }

    public resetVardiffWindow(now = Date.now()) {
        this.vardiffWindowStartedAt = now;
        this.vardiffWindowShares = 0;
        this.vardiffWindowWork = 0;
    }

    public async flush(client: ClientEntity) {
        if (this.currentTimeSlot == null) return;
        await this.clientStatisticsService.update({ time: this.currentTimeSlot, shares: this.shares,
            acceptedCount: this.acceptedCount, address: client.address, clientName: client.clientName,
            sessionId: client.sessionId });
    }

}
