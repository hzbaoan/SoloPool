import { createHash } from 'node:crypto';
import {
    createBitcoinP2pMessage,
    parseBitcoinP2pFrame,
    parseBitcoinP2pHeader,
    parseHeadersMessage,
    hasValidP2pProofOfWork,
} from './bitcoin-p2p-fast.service';

const REGTEST_MAGIC = 0xdab5bffa;

describe('Bitcoin P2P fast peer transport codecs', () => {
    it('frames messages with network magic and the Bitcoin double-SHA256 checksum', () => {
        const payload = Buffer.from('regtest');
        const frame = createBitcoinP2pMessage('ping', payload, REGTEST_MAGIC);
        expect(frame.readUInt32LE(0)).toBe(REGTEST_MAGIC);
        const checksum = createHash('sha256').update(createHash('sha256').update(payload).digest()).digest().subarray(0, 4);
        expect(frame.subarray(20, 24)).toEqual(checksum);
        expect(parseBitcoinP2pFrame(frame, REGTEST_MAGIC)).toEqual({ command: 'ping', payload });
    });

    it('accepts incoming frames with an incorrect payload checksum without hashing them', () => {
        const payload = Buffer.from('regtest');
        const frame = createBitcoinP2pMessage('ping', payload, REGTEST_MAGIC);
        frame[20] ^= 0xff;
        const hashes = jest.spyOn(require('node:crypto'), 'createHash');
        try {
            expect(parseBitcoinP2pFrame(frame, REGTEST_MAGIC)).toEqual({ command: 'ping', payload });
            expect(hashes).not.toHaveBeenCalled();
        } finally { hashes.mockRestore(); }
    });

    it('rejects wrong magic, invalid commands, oversized payloads and incomplete frames', () => {
        const frame = createBitcoinP2pMessage('verack', Buffer.alloc(0), REGTEST_MAGIC);
        expect(() => parseBitcoinP2pFrame(frame, 0xd9b4bef9)).toThrow('network magic');
        expect(() => parseBitcoinP2pFrame(Buffer.alloc(10), REGTEST_MAGIC)).toThrow('short');
        expect(() => parseBitcoinP2pFrame(Buffer.concat([frame, Buffer.alloc(1)]), REGTEST_MAGIC)).toThrow('frame length');
        const truncated = createBitcoinP2pMessage('ping', Buffer.alloc(8), REGTEST_MAGIC).subarray(0, 28);
        expect(() => parseBitcoinP2pFrame(truncated, REGTEST_MAGIC)).toThrow('frame length');
        const invalidCommand = Buffer.from(frame);
        invalidCommand[4] = 0x1f;
        expect(() => parseBitcoinP2pFrame(invalidCommand, REGTEST_MAGIC)).toThrow('command');
        const invalidPadding = Buffer.from(frame);
        invalidPadding[15] = 1;
        expect(() => parseBitcoinP2pFrame(invalidPadding, REGTEST_MAGIC)).toThrow('command padding');
        const oversized = Buffer.from(frame);
        oversized.writeUInt32LE(4 * 1024 * 1024 + 1, 16);
        expect(() => parseBitcoinP2pFrame(oversized, REGTEST_MAGIC)).toThrow('too large');
    });

    it('decodes the header fields and computes the displayed block hash', () => {
        const header = Buffer.alloc(80);
        header.writeUInt32LE(4, 0);
        Buffer.from('11'.repeat(32), 'hex').reverse().copy(header, 4);
        header.writeUInt32LE(1700000000, 68);
        header.writeUInt32LE(0x207fffff, 72);
        const announcement = parseBitcoinP2pHeader(header, '127.0.0.1:18444');
        expect(announcement.previousBlockHash).toBe('11'.repeat(32));
        expect(announcement.blockHash).toMatch(/^[0-9a-f]{64}$/);
        expect(announcement).toMatchObject({ version: 4, time: 1700000000, bits: 0x207fffff, peer: '127.0.0.1:18444' });
        const ownedHeader = Buffer.from(header);
        header.fill(0);
        expect(announcement.header).toEqual(ownedHeader);
    });

    it('checks proof of work against the compact target and network limit', () => {
        const genesis = Buffer.from(
            '01000000' + '00'.repeat(32) +
            '3ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a' +
            '29ab5f49ffff001d1dac2b7c',
            'hex');
        const mainnetPowLimit = (0xffffn << 208n);
        expect(hasValidP2pProofOfWork(genesis, mainnetPowLimit)).toBe(true);
        expect(hasValidP2pProofOfWork(genesis, mainnetPowLimit >> 1n)).toBe(false);
        const invalidBits = Buffer.from(genesis);
        invalidBits.writeUInt32LE(0x1d80ffff, 72);
        expect(hasValidP2pProofOfWork(invalidBits, mainnetPowLimit)).toBe(false);
    });

    it('parses linked headers and requires zero transaction counts', () => {
        const first = Buffer.alloc(80);
        first.writeUInt32LE(1, 0);
        const second = Buffer.alloc(80);
        parseBitcoinP2pHeader(first).blockHash;
        const firstHashLe = Buffer.from(parseBitcoinP2pHeader(first).blockHash, 'hex').reverse();
        firstHashLe.copy(second, 4);
        second.writeUInt32LE(2, 0);
        const payload = Buffer.concat([Buffer.from([2]), first, Buffer.from([0]), second, Buffer.from([0])]);
        const decoded = parseHeadersMessage(payload, 'peer');
        expect(decoded).toHaveLength(2);
        expect(decoded[1].previousBlockHash).toBe(decoded[0].blockHash);
        expect(decoded[0].peer).toBe('peer');

        const invalid = Buffer.concat([Buffer.from([1]), first, Buffer.from([1])]);
        expect(() => parseHeadersMessage(invalid)).toThrow('transaction count');
        expect(() => parseHeadersMessage(Buffer.from([1, 1, 2]))).toThrow('truncated');
    });
});
