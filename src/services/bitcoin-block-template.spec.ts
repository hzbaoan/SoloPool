import { bitcoinTargetFromBits, validateBitcoinBlockTemplate } from './bitcoin-block-template';

const mainTarget = (0xffffn << 208n).toString(16).padStart(64, '0');
const regtestTarget = `7fffff${'00'.repeat(29)}`;
const now = Date.UTC(2026, 10, 26);
const valid = () => ({
    height: 101, previousblockhash: '11'.repeat(32), transactions: [], version: 0x20000000,
    bits: '1d00ffff', target: mainTarget, coinbasevalue: 5000000000,
    curtime: Math.floor(Date.now() / 1000), mintime: 1,
} as any);

describe('authoritative Bitcoin template validation', () => {
    beforeEach(() => {
        jest.spyOn(Date, 'now').mockReturnValue(now);
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it.each(['mainnet', 'bitcoin', 'testnet', 'MAINNET', 'regtest'])('accepts difficulty-one GBT on %s', network => {
        expect(() => validateBitcoinBlockTemplate(valid(), network)).not.toThrow();
    });

    it('allows the regtest target only on the configured regtest network', () => {
        const template = { ...valid(), bits: '207fffff', target: regtestTarget };
        expect(() => validateBitcoinBlockTemplate(template, 'regtest')).not.toThrow();
        for (const network of ['mainnet', 'bitcoin', 'testnet', 'unknown']) {
            expect(() => validateBitcoinBlockTemplate(template, network)).toThrow(/powLimit/);
        }
    });

    it.each([
        { label: 'zero height', change: { height: 0 } },
        { label: 'fractional height', change: { height: 101.5 } },
        { label: 'height overflow', change: { height: 0x80000000 } },
        { label: 'missing parent hash', change: { previousblockhash: undefined } },
        { label: 'non-hex parent hash', change: { previousblockhash: 'zz'.repeat(32) } },
        { label: 'null transactions', change: { transactions: null } },
        { label: 'null transaction', change: { transactions: [null] } },
        { label: 'odd-length transaction', change: { transactions: [{ data: '123' }] } },
        { label: 'non-hex transaction', change: { transactions: [{ data: 'zz' }] } },
        { label: 'fractional reward', change: { coinbasevalue: 0.5 } },
        { label: 'negative reward', change: { coinbasevalue: -1 } },
        { label: 'unsafe reward', change: { coinbasevalue: Number.MAX_SAFE_INTEGER + 1 } },
        { label: 'reward above MAX_MONEY', change: { coinbasevalue: 21000000 * 100000000 + 1 } },
        { label: 'fractional version', change: { version: 1.5 } },
        { label: 'version overflow', change: { version: 0x80000000 } },
        { label: 'required bit missing from version', change: { vbrequired: 0x2000 } },
        { label: 'negative required bit mask', change: { vbrequired: -1 } },
        { label: 'required bit mask overflow', change: { vbrequired: 0x100000000 } },
        { label: 'fractional time', change: { curtime: 1.5 } },
        { label: 'time overflow', change: { curtime: 0x100000000 } },
        { label: 'negative minimum time', change: { mintime: -1 } },
        { label: 'minimum exceeds current time', change: { curtime: 1, mintime: 2 } },
        { label: 'future template', change: { curtime: Math.floor(now / 1000) + 7201 } },
        { label: 'missing target', change: { target: undefined } },
        { label: 'short target', change: { target: 'ff' } },
        { label: 'target inconsistent with bits', change: { target: '00'.repeat(32) } },
        { label: 'signed compact target', change: { bits: '1d80ffff' } },
        { label: 'compact prefix junk', change: { bits: '1d00ffff00' } },
        { label: 'compact hex junk', change: { bits: '1d00ffzz' } },
        { label: 'compact 256-bit overflow', change: { bits: '23000001' } },
        { label: 'zero compact target', change: { bits: '00000000' } },
    ])('rejects $label', ({ change }) => {
        expect(() => validateBitcoinBlockTemplate({ ...valid(), ...change }, 'mainnet')).toThrow();
    });

    it('accepts the exact two-hour future limit and rejects the next second', () => {
        const limit = Math.floor(now / 1000) + 7200;
        expect(() => validateBitcoinBlockTemplate({ ...valid(), curtime: limit }, 'mainnet')).not.toThrow();
        expect(() => validateBitcoinBlockTemplate({ ...valid(), curtime: limit + 1 }, 'mainnet')).toThrow(/time/);
    });

    it('permits absent optional minimum/required fields and checks supplied required bits', () => {
        const template = valid();
        delete template.mintime;
        expect(() => validateBitcoinBlockTemplate(template, 'mainnet')).not.toThrow();
        expect(() => validateBitcoinBlockTemplate({ ...template, version: 0x20002000, vbrequired: 0x2000 }, 'bitcoin')).not.toThrow();
    });

    it.each([
        [0x01010000, 1n], [0x02008000, 128n], [0x03008000, 32768n],
        [0x1d00ffff, 0xffffn << 208n], [0x207fffff, 0x7fffffn << 232n],
    ])('decodes compact target %s exactly without floating-point arithmetic', (bits, target) => {
        expect(bitcoinTargetFromBits(bits as number)).toBe(target);
    });

    it.each([0, -1, 1.5, 0x100000000, 0x01000001, 0x01800001, 0x21010000, 0x23000001])
    ('rejects invalid compact target %s', bits => {
        expect(() => bitcoinTargetFromBits(bits)).toThrow();
    });
});
