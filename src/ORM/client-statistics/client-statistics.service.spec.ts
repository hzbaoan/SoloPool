import { NodeSqlite } from '../node-sqlite';
import { DataSource } from 'typeorm';
import { ClientStatisticsEntity } from './client-statistics.entity';
import { ClientStatisticsService } from './client-statistics.service';

describe('ClientStatisticsService charts', () => {
  const now = Date.UTC(2026, 10, 26, 1);
  const since = now - 24 * 60 * 60 * 1000;
  afterEach(() => jest.restoreAllMocks());

  it.each([
    { method: 'getChartDataForSite', args: [] },
    { method: 'getChartDataForAddress', args: ['address'] },
    { method: 'getChartDataForGroup', args: ['address', 'worker'] },
    { method: 'getChartDataForSession', args: ['address', 'worker', 'session'] },
  ] as const)('binds the cutoff and scope for $method without copying the result array', async ({ method, args }) => {
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const rows = [{ label: now - 600000, data: 100 }, { label: now, data: 200 }];
    const query = jest.fn().mockResolvedValue(rows);
    const service = new ClientStatisticsService({ query } as any);
    const result = await (service[method] as (...args: readonly string[]) => Promise<unknown>)(...args);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('entry.time > ?'), [...args, since]);
    expect(result).toBe(rows);
    expect(result).toEqual([{ label: new Date(now - 600000).toISOString(), data: 100 }]);
  });

  it('returns an empty chart for zero or one sample', async () => {
    const query = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ label: now, data: 1 }]);
    const service = new ClientStatisticsService({ query } as any);
    await expect(service.getChartDataForSite()).resolves.toEqual([]);
    await expect(service.getChartDataForSite()).resolves.toEqual([]);
  });

  it('preserves SQL aggregation, scope isolation, rounding, order and cutoff in real SQLite', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const database = await new DataSource({
      type: 'better-sqlite3', driver: NodeSqlite, database: ':memory:', synchronize: true, entities: [ClientStatisticsEntity],
    }).initialize();
    try {
      const repository = database.getRepository(ClientStatisticsEntity);
      const service = new ClientStatisticsService(repository);
      const miners = [
        { address: 'address-a', clientName: 'worker-a', sessionId: 'session-a', shares: 1 },
        { address: 'address-a', clientName: 'worker-a', sessionId: 'session-b', shares: 2 },
        { address: 'address-a', clientName: 'worker-b', sessionId: 'session-a', shares: 3 },
        { address: 'address-b', clientName: 'worker-a', sessionId: 'session-a', shares: 4 },
      ];
      const times = [since, now - 1800000, now - 1200000, now - 600000, now];
      await repository.insert(times.flatMap(time => miners.map(miner => ({ ...miner, time }))));
      const expected = (shares: number, round = false) => times.slice(1, -1).map(time => ({
        label: new Date(time).toISOString(),
        data: round ? Math.round(shares * 4294967296 / 600) : shares * 4294967296 / 600,
      }));
      await expect(service.getChartDataForSite()).resolves.toEqual(expected(10, true));
      await expect(service.getChartDataForAddress('address-a')).resolves.toEqual(expected(6));
      await expect(service.getChartDataForGroup('address-a', 'worker-a')).resolves.toEqual(expected(3));
      await expect(service.getChartDataForSession('address-a', 'worker-a', 'session-a')).resolves.toEqual(expected(1));
      await expect(service.getChartDataForAddress("' OR 1=1 --")).resolves.toEqual([]);
    } finally { await database.destroy(); }
  });
});
