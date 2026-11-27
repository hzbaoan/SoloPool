import { isIP } from 'node:net';

export interface P2pEndpoint {
    host: string;
    port: number;
}

export function defaultP2pPort(network: string): number {
    switch (network.toLowerCase()) {
        case 'mainnet': case 'bitcoin': return 8333;
        case 'testnet': return 18333;
        case 'regtest': return 18444;
        default: throw new Error(`Unsupported P2P network: ${network}`);
    }
}

export function parseEndpoint(peer: string, network: string, allowDefaultPort: boolean): P2pEndpoint {
    if (typeof peer !== 'string') throw new RangeError('Peer is required');
    const text = peer.trim();
    let host: string;
    let portText: string | undefined;
    if (text.startsWith('[')) {
        const close = text.indexOf(']');
        if (close < 0 || text[close + 1] !== ':') throw new RangeError('IPv6 peers must use [address]:port format');
        host = text.slice(1, close);
        portText = text.slice(close + 2);
        if (isIP(host) !== 6) throw new RangeError('Invalid IPv6 address');
        const scope = ipv6ScopeSuffix(host);
        host = formatIpAddress(ipAddressBytes(host)) + scope;
    } else {
        const colon = text.lastIndexOf(':');
        if (colon < 0) {
            if (!allowDefaultPort) throw new RangeError('Peer must use host:port format');
            host = text;
        } else {
            if (text.indexOf(':') !== colon) throw new RangeError('IPv6 peers must use [address]:port format');
            host = text.slice(0, colon);
            portText = text.slice(colon + 1);
        }
    }
    if (!host || host.length > 253 || /\s/.test(host) ||
        (!isIP(host) && !/^[a-zA-Z0-9_](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9_-])?$/.test(host))) {
        throw new RangeError('Invalid peer host name or IP address');
    }
    const port = portText === undefined ? defaultP2pPort(network) : Number(portText);
    if ((portText !== undefined && !/^\d+$/.test(portText)) || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new RangeError('Peer port must be 1..65535');
    }
    return { host, port };
}

function normalizePeer(peer: string, network: string, allowDefaultPort: boolean): string {
    if (typeof peer !== 'string' || !peer.trim()) throw new RangeError('Peer is required');
    const { host, port } = parseEndpoint(peer, network, allowDefaultPort);
    return `${host.includes(':') ? `[${host}]` : host.toLowerCase()}:${port}`;
}

export function normalizeManagedPeer(peer: string, network: string): string {
    return normalizePeer(peer, network, false);
}

export function normalizeConfiguredPeer(peer: string, network: string): string {
    return normalizePeer(peer, network, true);
}

export function isIpv6PeerEndpoint(peer: string): boolean {
    return peer.startsWith('[');
}

function ipv6ScopeSuffix(host: string): string {
    const separator = host.indexOf('%');
    if (separator < 0) return '';
    const zone = host.slice(separator + 1);
    if (!/^\d+$/.test(zone)) return `%${zone}`;
    const scope = BigInt(zone);
    // IPAddress.TryParse treats an unresolvable numeric zone as an unspecified scope.
    return scope === 0n || scope > 0xffffffffn ? '' : `%${scope.toString()}`;
}

/** Decode an IP literal without DNS resolution. */
export function ipAddressBytes(host: string): Buffer {
    const family = isIP(host);
    if (family === 4) return Buffer.from(host.split('.').map(Number));
    if (family !== 6) throw new Error('Invalid IP address');
    const literal = host.split('%')[0];
    const halves = literal.split('::');
    const words = (part: string): number[] => part ? part.split(':').flatMap(word => {
        if (!word.includes('.')) return [parseInt(word, 16)];
        const bytes = word.split('.').map(Number);
        return [(bytes[0] << 8) | bytes[1], (bytes[2] << 8) | bytes[3]];
    }) : [];
    const left = words(halves[0]);
    const right = halves.length === 2 ? words(halves[1]) : [];
    const values = [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
    const bytes = Buffer.alloc(16);
    values.forEach((value, index) => { bytes.writeUInt16BE(value, index * 2); });
    return bytes;
}

export function isIpv4MappedAddress(bytes: Buffer): boolean {
    return bytes.length === 16 && bytes.subarray(0, 10).every(byte => byte === 0) &&
        bytes[10] === 255 && bytes[11] === 255;
}

/** Use the same compressed IPv6 form, including IPv4 mapped literals, as IPAddress.ToString. */
export function formatIpAddress(bytes: Buffer): string {
    if (bytes.length === 4) return [...bytes].join('.');
    if (bytes.length !== 16) throw new Error('Invalid IP address length');
    if (isIpv4MappedAddress(bytes)) return `::ffff:${formatIpAddress(bytes.subarray(12))}`;
    if (bytes.subarray(0, 12).every(byte => byte === 0) && (bytes[12] !== 0 || bytes[13] !== 0)) {
        return `::${formatIpAddress(bytes.subarray(12))}`;
    }
    if (bytes.subarray(0, 8).every(byte => byte === 0) && bytes[8] === 255 && bytes[9] === 255 &&
        bytes[10] === 0 && bytes[11] === 0) {
        return `::ffff:0:${formatIpAddress(bytes.subarray(12))}`;
    }
    const words = Array.from({ length: 8 }, (_, index) => bytes.readUInt16BE(index * 2));
    let bestStart = -1;
    let bestLength = 1;
    for (let index = 0; index < words.length;) {
        if (words[index] !== 0) { index++; continue; }
        let end = index + 1;
        while (end < words.length && words[end] === 0) end++;
        if (end - index > bestLength) { bestStart = index; bestLength = end - index; }
        index = end;
    }
    if (bestStart < 0) return words.map(word => word.toString(16)).join(':');
    return `${words.slice(0, bestStart).map(word => word.toString(16)).join(':')}::` +
        words.slice(bestStart + bestLength).map(word => word.toString(16)).join(':');
}

export function isPublicAddress(host: string): boolean {
    if (!isIP(host)) return false;
    let bytes = ipAddressBytes(host);
    if (isIpv4MappedAddress(bytes)) bytes = bytes.subarray(12);
    if (bytes.length === 16) {
        return (bytes[0] & 0xe0) === 0x20 &&
            !(bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8);
    }
    const [first, second, third] = bytes;
    return first !== 0 && first !== 10 && first !== 127 && first < 224 &&
        !(first === 100 && second >= 64 && second <= 127) &&
        !(first === 169 && second === 254) &&
        !(first === 172 && second >= 16 && second <= 31) &&
        !(first === 192 && second === 168) &&
        !(first === 192 && second === 0 && (third === 0 || third === 2)) &&
        !(first === 198 && (second === 18 || second === 19)) &&
        !(first === 198 && second === 51 && third === 100) &&
        !(first === 203 && second === 0 && third === 113);
}

/** Auto discovery accepts only public IP literals; manually configured nodes may be local or DNS names. */
export function tryNormalizePublicEndpoint(address: string, port?: number): string | null {
    if (typeof address !== 'string' || !address.trim()) return null;
    try {
        let host: string;
        let endpointPort: number;
        if (port != null) {
            host = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
            endpointPort = port;
        } else {
            ({ host, port: endpointPort } = parseEndpoint(address, 'mainnet', false));
        }
        if (!Number.isInteger(endpointPort) || endpointPort < 1 || endpointPort > 65535 || !isPublicAddress(host)) return null;
        let bytes = ipAddressBytes(host);
        if (isIpv4MappedAddress(bytes)) bytes = bytes.subarray(12);
        host = formatIpAddress(bytes) + (bytes.length === 16 ? ipv6ScopeSuffix(host) : '');
        return normalizeManagedPeer(`${bytes.length === 16 ? `[${host}]` : host}:${endpointPort}`, 'mainnet');
    } catch {
        return null;
    }
}
