import { NodeSqlite } from '../node-sqlite';
import { DataSource } from 'typeorm';
import { MinerStatisticsEntity } from './miner-statistics.entity';
import { MinerStatisticsService } from './miner-statistics.service';

describe('MinerStatisticsService accepted block reset', () => {
    it('resets shares and best difficulty for every address while preserving miner metadata', async () => {
        const database = await new DataSource({
            type: 'better-sqlite3', driver: NodeSqlite, database: ':memory:', synchronize: true, entities: [MinerStatisticsEntity],
        }).initialize();
        try {
            const repository = database.getRepository(MinerStatisticsEntity);
            const service = new MinerStatisticsService(repository);
            const miners = [
                { address: 'first-address', shares: 21, bestDifficulty: 123, bestDifficultyUserAgent: 'miner-one/1.0' },
                { address: 'second-address', shares: 44, bestDifficulty: 987, bestDifficultyUserAgent: 'miner-two/2.0' },
            ];
            await repository.save(miners);
            await database.query('UPDATE address_settings_entity SET updatedAt = ?', ['2026-11-26 08:44:51']);
            const scores = await service.getHighScores();
            expect(scores).toHaveLength(2);
            expect(scores.every(score => score.updatedAt === '2026-11-26T08:44:51.000Z')).toBe(true);
            const hydrated = await repository.findOneByOrFail({ address: miners[0].address });
            expect(hydrated.updatedAt.toISOString()).toBe('2026-11-26T08:44:51.000Z');

            const result = await service.resetBestDifficultyAndShares();

            expect(result.affected).toBe(2);
            expect(await repository.find({ order: { address: 'ASC' } })).toEqual(miners.map(miner => expect.objectContaining({
                address: miner.address, shares: 0, bestDifficulty: 0, bestDifficultyUserAgent: miner.bestDifficultyUserAgent,
            })));
        } finally {
            await database.destroy();
        }
    });
});
