import {
    formatIpAddress, ipAddressBytes, normalizeConfiguredPeer,
    normalizeManagedPeer, parseEndpoint, tryNormalizePublicEndpoint,
} from './bitcoin-p2p-endpoint';

describe('P2P endpoint normalization', () => {
    it('canonicalizes names, ports and IPv6 while permitting local configured nodes', () => {
        expect(normalizeManagedPeer(' NODE.Example.COM:08333 ', 'mainnet')).toBe('node.example.com:8333');
        expect(normalizeManagedPeer('[2001:0DB8:0:0::1]:8333', 'mainnet')).toBe('[2001:db8::1]:8333');
        expect(normalizeConfiguredPeer('localhost', 'regtest')).toBe('localhost:18444');
        expect(parseEndpoint('[::1]:18333', 'testnet', true)).toEqual({ host: '::1', port: 18333 });
        expect(normalizeManagedPeer('[2001:4860::1%003]:8333', 'mainnet')).toBe('[2001:4860::1%3]:8333');
        expect(normalizeManagedPeer('[2001:4860::1%0]:8333', 'mainnet')).toBe('[2001:4860::1]:8333');
        expect(normalizeManagedPeer('[2001:4860::1%4294967296]:8333', 'mainnet')).toBe('[2001:4860::1]:8333');
        expect(normalizeManagedPeer('[::192.1.2.3]:8333', 'mainnet')).toBe('[::192.1.2.3]:8333');
        expect(normalizeManagedPeer('[::ffff:0:8.8.8.8]:8333', 'mainnet')).toBe('[::ffff:0:8.8.8.8]:8333');
    });

    it.each(['node.example', '127.0.0.1:0', 'node:65536', '[::1]', '::1:8333', '[node]:8333', 'bad host:8333', 'node:1e3'])
    ('rejects malformed managed endpoint %s', peer => {
        expect(() => normalizeManagedPeer(peer, 'mainnet')).toThrow();
    });

    it.each([
        '0.1.2.3', '10.0.0.1', '127.0.0.1', '100.64.1.1', '169.254.1.1', '172.16.0.1',
        '192.168.0.1', '192.0.0.1', '192.0.2.1', '198.18.0.1', '198.51.100.1', '203.0.113.1',
        '224.0.0.1', '255.255.255.255', '::', '::1', 'fc00::1', 'fe80::1', 'ff00::1', '2001:db8::1',
        'node.example', '::ffff:192.168.0.1',
    ])('excludes nonpublic automatic address %s', host => {
        expect(tryNormalizePublicEndpoint(host, 8333)).toBeNull();
    });

    it('keeps public addresses and actual ports, including mapped IPv4 addresses', () => {
        expect(tryNormalizePublicEndpoint('8.8.4.4', 9333)).toBe('8.8.4.4:9333');
        expect(tryNormalizePublicEndpoint('[2001:4860:4860::8888]:9333')).toBe('[2001:4860:4860::8888]:9333');
        expect(tryNormalizePublicEndpoint('::ffff:8.8.8.8', 8333)).toBe('8.8.8.8:8333');
        expect(tryNormalizePublicEndpoint('8.8.8.8', 0)).toBeNull();
        expect(tryNormalizePublicEndpoint('8.8.8.8', 65536)).toBeNull();
        expect(tryNormalizePublicEndpoint('[2001:4860::8888%003]:8333')).toBe('[2001:4860::8888%3]:8333');
        expect(tryNormalizePublicEndpoint('2001:4860::8888%003', 8333)).toBe('[2001:4860::8888%3]:8333');
    });

    it.each(['::', '::1', '2001:4860:4860::8888', '::ffff:8.8.8.8', '2001:1:2:3:4:5:6:7', '::192.1.2.3', '::ffff:0:8.8.8.8'])
    ('roundtrips IP bytes for %s', host => {
        expect(ipAddressBytes(formatIpAddress(ipAddressBytes(host)))).toEqual(ipAddressBytes(host));
    });
});
