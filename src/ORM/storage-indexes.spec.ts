import { NodeSqlite } from './node-sqlite';
import { DataSource } from 'typeorm';
import { ClientEntity } from './client/client.entity';
import { ClientStatisticsEntity } from './client-statistics/client-statistics.entity';

describe('SQLite storage indexes', () => {
  it('reconciles indexes while preserving data, uniqueness and lookup plans', async () => {
    const database = await new DataSource({
      type: 'better-sqlite3', driver: NodeSqlite, database: ':memory:', synchronize: true,
      entities: [ClientEntity, ClientStatisticsEntity],
    }).initialize();
    try {
      const keys = ['address', 'clientName', 'sessionId'];
      const clientTable = database.getMetadata(ClientEntity).tableName;
      const statisticsTable = database.getMetadata(ClientStatisticsEntity).tableName;
      const redundantClientIndex = database.namingStrategy.indexName(clientTable, keys);
      const redundantStatisticsIndex = database.namingStrategy.indexName(statisticsTable, keys);
      // Seed redundant indexes to verify schema reconciliation on populated tables.
      await database.query(`CREATE UNIQUE INDEX "${redundantClientIndex}" ON "${clientTable}" ("address", "clientName", "sessionId")`);
      await database.query(`CREATE INDEX "${redundantStatisticsIndex}" ON "${statisticsTable}" ("address", "clientName", "sessionId")`);
      const clients = database.getRepository(ClientEntity);
      const statistics = database.getRepository(ClientStatisticsEntity);
      const scope = { address: 'address', clientName: 'worker', sessionId: 'session' };
      await clients.insert({ ...scope, startTime: new Date('2026-11-26T00:00:00Z'), hashRate: 123 });
      await statistics.insert([{ ...scope, time: 1, shares: 2 }, { ...scope, time: 2, shares: 3 }]);

      const changes = await database.driver.createSchemaBuilder().log();
      expect(changes.upQueries.map(query => query.query).sort()).toEqual([
        `DROP INDEX "${redundantClientIndex}"`, `DROP INDEX "${redundantStatisticsIndex}"`,
      ].sort());
      await database.synchronize();
      expect(await clients.count()).toBe(1);
      expect(await clients.findOneByOrFail(scope)).toMatchObject({ ...scope, hashRate: 123 });
      expect((await statistics.find({ order: { time: 'ASC' } })).map(row => [row.time, row.shares])).toEqual([[1, 2], [2, 3]]);
      await expect(clients.insert({ ...scope, startTime: new Date() })).rejects.toThrow(/UNIQUE constraint failed/);
      expect((await database.driver.createSchemaBuilder().log()).upQueries).toHaveLength(0);

      const clientIndexes: { name: string; origin: string }[] = await database.query(`PRAGMA index_list("${clientTable}")`);
      expect(clientIndexes).toHaveLength(1);
      expect(clientIndexes[0].origin).toBe('pk');
      const statisticsIndexes: { name: string }[] = await database.query(`PRAGMA index_list("${statisticsTable}")`);
      const sessionRangeIndex = database.namingStrategy.indexName(statisticsTable, [...keys, 'time']);
      const timeIndex = database.namingStrategy.indexName(statisticsTable, ['time']);
      expect(statisticsIndexes.map(index => index.name).sort()).toEqual([sessionRangeIndex, timeIndex].sort());

      for (let length = 1; length <= keys.length; length++) {
        const filter = keys.slice(0, length).map(key => `"${key}" = ?`).join(' AND ');
        const parameters = [scope.address, scope.clientName, scope.sessionId].slice(0, length);
        const plan: { detail: string }[] = await database.query(
          `EXPLAIN QUERY PLAN SELECT * FROM "${clientTable}" WHERE ${filter}`, parameters);
        expect(plan.some(step => step.detail.includes('USING PRIMARY KEY'))).toBe(true);
      }
      const sessionFilter = 'address = ? AND clientName = ? AND sessionId = ?';
      for (const query of [
        `SELECT * FROM "${statisticsTable}" WHERE ${sessionFilter}`,
        `SELECT time, SUM(shares) FROM "${statisticsTable}" WHERE ${sessionFilter} AND time > 0 GROUP BY time ORDER BY time LIMIT 144`,
      ]) {
        const plan: { detail: string }[] = await database.query(`EXPLAIN QUERY PLAN ${query}`,
          [scope.address, scope.clientName, scope.sessionId]);
        expect(plan.some(step => step.detail.includes(`USING INDEX ${sessionRangeIndex}`))).toBe(true);
      }
    } finally { await database.destroy(); }
  });
});
