import { normalizeStateJsonProperties, parseStateJson } from './state-json';

describe('State JSON parsing', () => {
    it('accepts BOM, line and block comments and trailing commas at all record levels', () => {
        expect(parseStateJson('\ufeff{ // settings\r\n "peers": ["node:8333", /* last */], "enabled": true, }'))
            .toEqual({ peers: ['node:8333'], enabled: true });
    });

    it('preserves comments, escaped quotes and trailing comma patterns inside strings', () => {
        const strings = ['http://node:8333/a', '/* literal */', ',}', ',]', '\\"//still inside the string', '\\\\"/*literal*/'];
        const encoded = `${JSON.stringify({ strings }).slice(0, -1)},}`;
        expect(parseStateJson(encoded)).toEqual({ strings });
    });

    it.each(['{ "x": 1 /*', '[1,,]', '{"x":1/**/2}', '{"x":"unterminated}'])
        ('continues to reject malformed state %s', source => {
            expect(() => parseStateJson(source)).toThrow();
        });

    it('normalizes mixed member casing recursively without changing peer values', () => {
        expect(normalizeStateJsonProperties({ sETTINGS: { ENABLED: false }, PEERHISTORY: [{ PEER: 'Node:8333' }] },
            ['settings', 'enabled', 'peerHistory', 'peer'])).toEqual({
            settings: { enabled: false }, peerHistory: [{ peer: 'Node:8333' }],
        });
    });
});
