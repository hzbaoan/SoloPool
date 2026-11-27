import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import type { HighScore } from '@solo-pool/shared';
import { utcTimestamp } from '@solo-pool/shared';

import { MinerStatisticsEntity } from './miner-statistics.entity';

@Injectable()
export class MinerStatisticsService {

    constructor(
        @InjectRepository(MinerStatisticsEntity)
        private minerStatisticsRepository: Repository<MinerStatisticsEntity>
    ) {

    }

    public async getStatistics(address: string, createIfNotFound: boolean) {
        const statistics = await this.minerStatisticsRepository.findOne({ where: { address } });
        if (createIfNotFound === true && statistics == null) {
            // It's possible to have a race condition here so if we get a PK violation, fetch it
            try {
                return await this.createNew(address);
            } catch {
                return await this.minerStatisticsRepository.findOne({ where: { address } });
            }
        }
        return statistics;
    }

    public async updateBestDifficulty(address: string, bestDifficulty: number, bestDifficultyUserAgent: string) {
        return this.minerStatisticsRepository.createQueryBuilder()
            .update(MinerStatisticsEntity).set({ bestDifficulty, bestDifficultyUserAgent })
            .where('address = :address AND bestDifficulty < :bestDifficulty', { address, bestDifficulty }).execute();
    }

    public async getHighScores(): Promise<HighScore[]> {
        const rows = await this.minerStatisticsRepository.createQueryBuilder()
            .select('"updatedAt", "bestDifficulty", "bestDifficultyUserAgent"')
            .orderBy('"bestDifficulty"', 'DESC')
            .limit(10)
            .execute();
        return rows.map(row => ({ ...row, updatedAt: utcTimestamp(row.updatedAt) }));
    }

    public async createNew(address: string) {
        return await this.minerStatisticsRepository.save({ address });
    }

    public async resetBestDifficultyAndShares() {
        return await this.minerStatisticsRepository.createQueryBuilder()
            .update(MinerStatisticsEntity)
            .set({ shares: 0, bestDifficulty: 0 })
            .execute();
    }
}
