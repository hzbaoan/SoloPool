import { normalizeUuid } from './uuid';

describe('UUID configuration parsing', () => {
    const uuid = 'efad6b41-fdb6-488f-9f3f-a96f111f9342';
    it.each([
        uuid, uuid.toUpperCase(), ` ${uuid}\t`, uuid.replace(/-/g, ''),
        `{${uuid}}`, `(${uuid})`,
        '{0xefad6b41,0xfdb6,0x488f,{0x9f,0x3f,0xa9,0x6f,0x11,0x1f,0x93,0x42}}',
        '{ 0xEFAD6B41, 0xFDB6, 0x488F, { 0x9F, 0x3F, 0xA9, 0x6F, 0x11, 0x1F, 0x93, 0x42 } }',
        '{0x+0000efad6b41,0xfdb6,0x488f,{0x009f,0x3f,0xa9,0x6f,0x11,0x1f,0x93,0x42}}',
    ])('normalizes the supported Guid representation %s', value => {
        expect(normalizeUuid(value)).toBe(uuid);
    });
    it('pads X format components and accepts an empty Guid', () => {
        expect(normalizeUuid('{0x1,0x2,0x3,{0x4,0x5,0x6,0x7,0x8,0x9,0xa,0xb}}'))
            .toBe('00000001-0002-0003-0405-060708090a0b');
        expect(normalizeUuid('0'.repeat(32))).toBe('00000000-0000-0000-0000-000000000000');
    });
    it.each(['', 'bad', uuid.slice(1), `{${uuid})`, `{${uuid.replace(/-/g, '')}}`,
        uuid.replace('-', ' '), '{0x100000000,0x2,0x3,{0x4,0x5,0x6,0x7,0x8,0x9,0xa,0xb}}', null, 123])
    ('rejects invalid representations %s', value => expect(normalizeUuid(value)).toBeNull());
});
