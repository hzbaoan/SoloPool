import { DateTimeTransformer } from './DateTimeTransformer';

describe('UTC database timestamps', () => {
    it('never serializes a Date through locale-dependent wall time', () => {
        const transformer = new DateTimeTransformer();
        const date = new Date('2026-11-26T08:44:51.123Z');
        expect(transformer.to(date)).toBeInstanceOf(Date);
        expect(transformer.to(date).toISOString()).toBe('2026-11-26T08:44:51.123Z');
        expect(transformer.from('2026-11-26 08:44:51.123').toISOString()).toBe(date.toISOString());
        expect(transformer.from('2026-11-26T16:44:51.123+08:00').toISOString()).toBe(date.toISOString());
    });

    it('preserves database nulls and rejects ambiguous or invalid write values', () => {
        const transformer = new DateTimeTransformer();
        expect(transformer.to(null)).toBeNull();
        expect(transformer.from(undefined)).toBeUndefined();
        expect(() => transformer.to('not-a-date')).toThrow('Invalid UTC');
    });
});
