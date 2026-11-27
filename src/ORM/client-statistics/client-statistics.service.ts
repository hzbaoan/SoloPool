import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import type { ChartPoint } from '@solo-pool/shared';

import { ClientStatisticsEntity } from './client-statistics.entity';


@Injectable()
export class ClientStatisticsService {

    constructor(


        @InjectRepository(ClientStatisticsEntity)
        private clientStatisticsRepository: Repository<ClientStatisticsEntity>,
    ) {

    }

    public async update(clientStatistic: Partial<ClientStatisticsEntity>) {

        await this.clientStatisticsRepository.update({
            address: clientStatistic.address,
            clientName: clientStatistic.clientName,
            sessionId: clientStatistic.sessionId,
            time: clientStatistic.time
        },
            {
                shares: clientStatistic.shares,
                acceptedCount: clientStatistic.acceptedCount,
                updatedAt: new Date()
            });

    }
    public async insert(clientStatistic: Partial<ClientStatisticsEntity>) {
        // If no rows were updated, insert a new record
        await this.clientStatisticsRepository.insert(clientStatistic);
    }

    public async deleteOldStatistics() {
        const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

        return await this.clientStatisticsRepository
            .createQueryBuilder()
            .delete()
            .from(ClientStatisticsEntity)
            .where('time < :time', { time: oneDayAgo.getTime() })
            .execute();
    }

    public getChartDataForSite(): Promise<ChartPoint[]> {
        return this.getChartData('', [], true);
    }

    public getChartDataForAddress(address: string): Promise<ChartPoint[]> {
        return this.getChartData('entry.address = ? AND ', [address]);
    }

    public getChartDataForGroup(address: string, clientName: string): Promise<ChartPoint[]> {
        return this.getChartData('entry.address = ? AND entry.clientName = ? AND ', [address, clientName]);
    }

    public getChartDataForSession(address: string, clientName: string, sessionId: string): Promise<ChartPoint[]> {
        return this.getChartData('entry.address = ? AND entry.clientName = ? AND entry.sessionId = ? AND ',
            [address, clientName, sessionId]);
    }

    private async getChartData(filter: string, parameters: string[], round = false): Promise<ChartPoint[]> {
        const hashRate = '(SUM(shares) * 4294967296) / 600';
        const rows = await this.clientStatisticsRepository.query(`
            SELECT time AS label, ${round ? `ROUND(${hashRate})` : hashRate} AS data
            FROM client_statistics_entity AS entry
            WHERE ${filter}entry.time > ?
            GROUP BY time
            ORDER BY time
            LIMIT 144;
        `, [...parameters, Date.now() - 24 * 60 * 60 * 1000]);

        // Keep the existing contract: omit the newest, incomplete sample.
        rows.pop();
        for (const row of rows) row.label = new Date(row.label).toISOString();
        return rows;
    }
}
