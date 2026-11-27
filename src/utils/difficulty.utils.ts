import { doubleSha256 } from './hashes';

const DIFF_ONE_TARGET = 0xffffn << 208n;

export const DifficultyUtils = {
    calculateDifficulty(header: Buffer): { submissionDifficulty: number; hashValue: bigint } {
        const hash = doubleSha256(header);
        const hashValue = hash.readBigUInt64LE(0) | (hash.readBigUInt64LE(8) << 64n) |
            (hash.readBigUInt64LE(16) << 128n) | (hash.readBigUInt64LE(24) << 192n);
        return { submissionDifficulty: hashValue === 0n ? Number.MAX_VALUE : Number(DIFF_ONE_TARGET) / Number(hashValue),
            hashValue };
    },

    meetsTarget(hash: bigint, bits: number): boolean {
        const exponent = bits >>> 24;
        const mantissa = bits & 0x007fffff;
        if (!mantissa || (bits & 0x00800000)) return false;
        const shift = 8 * (exponent - 3);
        const target = shift >= 0 ? BigInt(mantissa) << BigInt(shift) : BigInt(mantissa) >> BigInt(-shift);
        return hash >= 0n && target > 0n && target < (1n << 256n) && hash <= target;
    }
};
