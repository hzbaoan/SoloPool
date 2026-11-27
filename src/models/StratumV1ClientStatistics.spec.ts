import { StratumV1ClientStatistics } from './StratumV1ClientStatistics';
import type { ClientEntity } from '../ORM/client/client.entity';
import { readVarDiffOptions, type VarDiffOptions } from './StratumV1ClientStatistics';

describe('in-memory share statistics', () => {
    it('keeps hash rate finite when shares arrive in the same millisecond and flushes on disconnect', async () => {
        const repository = { insert: jest.fn(), update: jest.fn() };
        const statistics = new StratumV1ClientStatistics(repository as any);
        const client = { address: 'address', clientName: 'worker', sessionId: 'session' } as ClientEntity;
        await statistics.addShares(client, 1024);
        await statistics.addShares(client, 1024);
        expect(Number.isFinite(statistics.hashRate)).toBe(true);
        await statistics.flush(client);
        expect(repository.update).toHaveBeenCalledWith(expect.objectContaining({ shares: 2048, acceptedCount: 2 }));
    });
    it('retargets toward the configured shares-per-minute rate and bounds upward steps', () => {
        const options = vardiffOptions({ targetSharesPerMinute: 6, retargetIntervalSeconds: 30,
            maxStepUp: 2, maxStepUpBurst: 4, retargetShareBurst: 100 });
        const statistics: any = new StratumV1ClientStatistics({} as any, options);
        const start = statistics.vardiffWindowStartedAt;
        statistics.vardiffWindowWork = 6 * 1024;
        statistics.vardiffWindowShares = 6;
        expect(statistics.getSuggestedDifficulty(1024, start + 30000)).toBe(2048);
    });

    it('lowers difficulty for a silent miner by at most the configured step per window', () => {
        const options = vardiffOptions({ maxStepDown: 0.25, min: 1, max: 10000 });
        const statistics: any = new StratumV1ClientStatistics({} as any, options);
        const start = statistics.vardiffWindowStartedAt;
        expect(statistics.getSuggestedDifficulty(1024, start + 30000)).toBe(256);
        expect(statistics.getSuggestedDifficulty(256, start + 60000)).toBe(64);
        expect(statistics.getSuggestedDifficulty(64, start + 90000)).toBe(16);
        expect(statistics.getSuggestedDifficulty(16, start + 120000)).toBe(4);
        expect(statistics.getSuggestedDifficulty(4, start + 150000)).toBe(1);
    });

    it('reads environment settings and clamps invalid or out-of-range difficulty values', () => {
        const values = {
            DIFFICULTY_DEFAULT: '1000', DIFFICULTY_MIN: '10', DIFFICULTY_MAX: '100',
            DIFFICULTY_TARGET_SHARES_PER_MINUTE: '0', DIFFICULTY_RETARGET_INTERVAL_SECONDS: '-5',
            DIFFICULTY_VARIANCE_PERCENT: '150', DIFFICULTY_RETARGET_SMOOTHING: '0.01',
            DIFFICULTY_MAX_STEP_UP: '0.5', DIFFICULTY_MAX_STEP_UP_BURST: '1',
            DIFFICULTY_MAX_STEP_DOWN: '2',
        };
        const config = readVarDiffOptions({ get: key => values[key] });
        expect(config.defaultDifficulty).toBe(100);
        expect(config.min).toBe(10);
        expect(config.max).toBe(100);
        expect(config.targetSharesPerMinute).toBe(0.05);
        expect(config.retargetIntervalSeconds).toBe(1);
        expect(config.variancePercent).toBe(90);
        expect(config.retargetSmoothing).toBe(0.05);
        expect(config.maxStepUp).toBe(1.1);
        expect(config.maxStepUpBurst).toBe(1.1);
        expect(config.maxStepDown).toBe(0.95);
    });
});

describe('deterministic VarDiff windows', () => {
    const start = Date.UTC(2026, 10, 26, 0, 0, 0);
    const client = { address: 'address', clientName: 'worker', sessionId: 'session' } as ClientEntity;
    beforeEach(() => { jest.useFakeTimers({ now: start }); });
    afterEach(() => { jest.useRealTimers(); });

    function statistics(overrides: Partial<VarDiffOptions> = {}) {
        return new StratumV1ClientStatistics({ insert: jest.fn(), update: jest.fn() } as any,
            vardiffOptions({ retargetSmoothing: 0.25, ...overrides }));
    }

    async function shares(value: StratumV1ClientStatistics, count: number, assignedDifficulty: number) {
        for (let index = 0; index < count; index++) await value.addShares(client, assignedDifficulty);
    }

    function at(milliseconds: number) {
        jest.setSystemTime(start + milliseconds);
        return start + milliseconds;
    }

    it('waits for the exact silent-window boundary and applies one bounded reduction per window', () => {
        const value = statistics();
        expect(value.getSuggestedDifficulty(1024, at(29999))).toBeNull();
        expect(value.getSuggestedDifficulty(1024, at(30000))).toBe(512);
        expect(value.getSuggestedDifficulty(512, at(59999))).toBeNull();
        expect(value.getSuggestedDifficulty(512, at(60000))).toBe(256);
    });

    it('requires the complete burst sample and caps its upward step', async () => {
        const value = statistics();
        await shares(value, 7, 1);
        expect(value.getSuggestedDifficulty(1, at(700))).toBeNull();
        await shares(value, 1, 1);
        expect(value.getSuggestedDifficulty(1, at(800))).toBe(32);
        expect(value.getSuggestedDifficulty(32, at(800))).toBeNull();
    });

    it('weights old assigned work instead of compounding the current session difficulty', async () => {
        const value = statistics({ targetSharesPerMinute: 12 });
        await shares(value, 8, 1);
        // Eight old difficulty-one jobs represent eight units, even after the
        // connection difficulty has increased to 32: 8 * 5 / 0.8 = 50.
        expect(value.getSuggestedDifficulty(32, at(800))).toBeCloseTo(50, 10);
    });

    it('does not retarget over 24 normally varying windows with the production smoothing', async () => {
        const value = statistics();
        const counts = [2, 4, 3, 2, 4, 3]; // Production target: three shares per 30 seconds.
        for (let window = 1; window <= 24; window++) {
            await shares(value, counts[(window - 1) % counts.length], 100);
            const now = at(window * 30000);
            expect(value.getSuggestedDifficulty(100, now)).toBeNull();
            // A completed stable window must be consumed, not evaluated twice.
            expect(value.getSuggestedDifficulty(100, now)).toBeNull();
        }
    });

    it('uses consecutive sparse windows to confirm a hashrate decrease before lowering difficulty', async () => {
        const value = statistics();
        await shares(value, 1, 100);
        expect(value.getSuggestedDifficulty(100, at(30000))).toBeNull();
        await shares(value, 1, 100);
        expect(value.getSuggestedDifficulty(100, at(60000))).toBeCloseTo(70.83333333333333, 10);
    });

    it('uses consecutive fast windows to confirm an increase and resets smoothing after retarget', async () => {
        const value = statistics({ retargetShareBurst: 100 });
        await shares(value, 6, 100);
        expect(value.getSuggestedDifficulty(100, at(30000))).toBeNull();
        await shares(value, 6, 100);
        const changed = value.getSuggestedDifficulty(100, at(60000));
        expect(changed).toBeCloseTo(143.75, 10);
        await shares(value, 3, changed);
        expect(value.getSuggestedDifficulty(changed, at(90000))).toBeNull();
    });

    it('retains an early non-burst sample until the normal window finishes', async () => {
        const value = statistics({ targetSharesPerMinute: 12 });
        await shares(value, 8, 100);
        expect(value.getSuggestedDifficulty(100, at(29000))).toBeNull();
        expect(value.getSuggestedDifficulty(100, at(30000))).toBeNull();
        expect(value.getSuggestedDifficulty(100, at(30000))).toBeNull();
    });

    it('consumes a minimum-bound silent window without repeatedly applying the same adjustment', () => {
        const value = statistics({ min: 1 });
        expect(value.getSuggestedDifficulty(1, at(30000))).toBeNull();
        // An independently changed session difficulty still waits for the next window.
        expect(value.getSuggestedDifficulty(2, at(30001))).toBeNull();
        expect(value.getSuggestedDifficulty(2, at(60000))).toBe(1);
    });

    it('consumes a maximum-bound burst before starting the next silent window', async () => {
        const value = statistics({ min: 1, max: 100 });
        await shares(value, 8, 99);
        expect(value.getSuggestedDifficulty(99, at(800))).toBe(100);
        await shares(value, 8, 99);
        expect(value.getSuggestedDifficulty(100, at(1600))).toBeNull();
        expect(value.getSuggestedDifficulty(100, at(31599))).toBeNull();
        expect(value.getSuggestedDifficulty(100, at(31600))).toBe(50);
    });

    it('rejects invalid current difficulties without consuming valid accumulated work', async () => {
        const value = statistics();
        await shares(value, 8, 1);
        for (const invalid of [0, -1, NaN, Infinity, -Infinity]) {
            expect(value.getSuggestedDifficulty(invalid, at(800))).toBeNull();
        }
        expect(value.getSuggestedDifficulty(1, at(800))).toBe(32);
    });
});

describe('share statistics time boundaries', () => {
    const start = Date.UTC(2026, 10, 26, 0, 0, 0);
    const client = { address: 'address', clientName: 'worker', sessionId: 'session' } as ClientEntity;
    beforeEach(() => { jest.useFakeTimers({ now: start }); });
    afterEach(() => { jest.useRealTimers(); });

    it('resets only the VarDiff observation window when a pending target becomes public', async () => {
        const repository = { insert: jest.fn(), update: jest.fn() };
        const statistics = new StratumV1ClientStatistics(repository as any);
        await statistics.addShares(client, 10);
        jest.setSystemTime(start + 5000);
        await statistics.addShares(client, 20);
        const hashRate = statistics.hashRate;
        statistics.resetVardiffWindow();
        expect(statistics.getSuggestedDifficulty(100, start + 34999)).toBeNull();
        expect(statistics.getSuggestedDifficulty(100, start + 35000)).toBe(50);
        expect(statistics.hashRate).toBe(hashRate);
        await statistics.flush(client);
        expect(repository.insert).toHaveBeenCalledTimes(1);
        expect(repository.update).toHaveBeenLastCalledWith(expect.objectContaining({
            time: start, shares: 30, acceptedCount: 2,
        }));
    });

    it('keeps the strict one-minute save threshold and flushes every accepted share', async () => {
        const repository = { insert: jest.fn(), update: jest.fn() };
        const statistics = new StratumV1ClientStatistics(repository as any);
        await statistics.addShares(client, 10);
        jest.setSystemTime(start + 60000);
        await statistics.addShares(client, 20);
        expect(repository.update).not.toHaveBeenCalled();
        jest.setSystemTime(start + 60001);
        await statistics.addShares(client, 30);
        expect(repository.update).toHaveBeenCalledTimes(1);
        expect(repository.update).toHaveBeenLastCalledWith(expect.objectContaining({
            time: start, shares: 60, acceptedCount: 3,
        }));
        expect(statistics.hashRate).toBeCloseTo(60 * 4294967296 / 60.001, 3);
        await statistics.flush(client);
        expect(repository.update).toHaveBeenCalledTimes(2);
        expect(repository.update).toHaveBeenLastCalledWith(expect.objectContaining({ shares: 60, acceptedCount: 3 }));
    });

    it('closes the old ten-minute bucket before inserting the first share in the new bucket', async () => {
        const writes: Array<{ operation: string; value: any }> = [];
        const repository = {
            insert: jest.fn(value => { writes.push({ operation: 'insert', value }); }),
            update: jest.fn(value => { writes.push({ operation: 'update', value }); }),
        };
        const statistics = new StratumV1ClientStatistics(repository as any);
        jest.setSystemTime(start + 599000);
        await statistics.addShares(client, 10);
        jest.setSystemTime(start + 599999);
        await statistics.addShares(client, 20);
        jest.setSystemTime(start + 600000);
        await statistics.addShares(client, 40);
        expect(writes).toEqual([
            { operation: 'insert', value: expect.objectContaining({ time: start, shares: 10, acceptedCount: 1 }) },
            { operation: 'update', value: expect.objectContaining({ time: start, shares: 30, acceptedCount: 2 }) },
            { operation: 'insert', value: expect.objectContaining({ time: start + 600000, shares: 40, acceptedCount: 1 }) },
        ]);
        expect(statistics.hashRate).toBe(70 * 4294967296);
        jest.setSystemTime(start + 600500);
        await statistics.addShares(client, 50);
        expect(statistics.hashRate).toBeCloseTo(120 * 4294967296 / 1.5, 3);
        await statistics.flush(client);
        expect(repository.update).toHaveBeenLastCalledWith(expect.objectContaining({
            time: start + 600000, shares: 90, acceptedCount: 2,
        }));
    });

    it('still measures the save throttle from database completion rather than share arrival', async () => {
        const repository = {
            insert: jest.fn(() => { jest.setSystemTime(start + 5000); }), update: jest.fn(),
        };
        const statistics = new StratumV1ClientStatistics(repository as any);
        await statistics.addShares(client, 10);
        jest.setSystemTime(start + 65000);
        await statistics.addShares(client, 20);
        expect(repository.update).not.toHaveBeenCalled();
        jest.setSystemTime(start + 65001);
        await statistics.addShares(client, 30);
        expect(repository.update).toHaveBeenCalledTimes(1);
    });
});

function vardiffOptions(overrides: Partial<VarDiffOptions> = {}): VarDiffOptions {
    return {
        min: 0.00001, max: 1e12, defaultDifficulty: 1024, targetSharesPerMinute: 6,
        retargetIntervalSeconds: 30, retargetShareBurst: 8, variancePercent: 30,
        retargetSmoothing: 1, maxStepUp: 2, maxStepUpBurst: 32, maxStepDown: 0.5,
        ...overrides,
    };
}
