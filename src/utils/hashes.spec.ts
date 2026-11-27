import { doubleSha256 } from './hashes';
import { crypto as bitcoinCrypto } from 'bitcoinjs-lib';

describe('native mining SHA-256', () => {
  it.each([0, 1, 31, 32, 64, 80, 255, 4096])('matches the independent BitcoinJS implementation for %s bytes without mutating input', size => {
    const bytes = Buffer.alloc(size, 0xa5), original = Buffer.from(bytes);
    const first = doubleSha256(bytes), second = doubleSha256(bytes);
    expect(first).toEqual(bitcoinCrypto.hash256(bytes));
    expect(bytes).toEqual(original);
    first[0] ^= 1;
    expect(second).toEqual(bitcoinCrypto.hash256(bytes));
    expect(first).not.toEqual(second);
  });
});
