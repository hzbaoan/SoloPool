import { DifficultyUtils } from './difficulty.utils';

describe('exact Bitcoin target comparison', () => {
    it('accepts a hash exactly at target and rejects the next integer', () => {
        const target = 0x7fffffn << 232n;
        expect(DifficultyUtils.meetsTarget(target, 0x207fffff)).toBe(true);
        expect(DifficultyUtils.meetsTarget(target + 1n, 0x207fffff)).toBe(false);
    });
    it('rejects negative, zero, and overflowing compact targets', () => {
        expect(DifficultyUtils.meetsTarget(0n, 0x20800001)).toBe(false);
        expect(DifficultyUtils.meetsTarget(0n, 0x20000000)).toBe(false);
        expect(DifficultyUtils.meetsTarget(0n, 0x23000001)).toBe(false);
    });
});
