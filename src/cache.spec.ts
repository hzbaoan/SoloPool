import { Cache } from './cache';

describe('bounded native TTL cache', () => {
  it('returns isolated snapshots and does not retain expired values', async () => {
    jest.useFakeTimers({ now: 1000 });
    try {
      const cache = new Cache(); const value = { amount: 1n, at: new Date(), list: [1] };
      await cache.set('key', value, 10); value.list.push(2);
      const first = await cache.get<typeof value>('key'); first.list.push(3);
      expect((await cache.get<typeof value>('key')).list).toEqual([1]);
      await jest.advanceTimersByTimeAsync(10); expect(await cache.get('key')).toBeUndefined();
    } finally { jest.useRealTimers(); }
  });
  it('bounds cardinality and rejects invalid TTLs', async () => {
    const cache = new Cache(); for (let i = 0; i < 257; i++) await cache.set(String(i), i);
    expect(await cache.get('0')).toBeUndefined(); expect(await cache.get('256')).toBe(256);
    await expect(cache.set('bad', 1, 0)).rejects.toThrow('TTL');
  });
});
