import { Controller, Get, NotFoundException, Param } from '@nestjs/common';
import { API_ROUTES, CLIENT_ROUTES } from '@solo-pool/shared';
import type { ChartPoint, ClientInfo, WorkerGroupInfo, WorkerInfo } from '@solo-pool/shared';

import { MinerStatisticsService } from '../../ORM/miner-statistics/miner-statistics.service';
import { ClientStatisticsService } from '../../ORM/client-statistics/client-statistics.service';
import { ClientService } from '../../ORM/client/client.service';


@Controller(API_ROUTES.client)
export class ClientController {

    constructor(
        private readonly clientService: ClientService,
        private readonly clientStatisticsService: ClientStatisticsService,
        private readonly minerStatisticsService: MinerStatisticsService
    ) { }


    @Get(CLIENT_ROUTES.info)
    async getClientInfo(@Param('address') address: string): Promise<ClientInfo<Date>> {

        const workers = await this.clientService.getByAddress(address);

        const minerStatistics = await this.minerStatisticsService.getStatistics(address, false);

        return {
            bestDifficulty: minerStatistics?.bestDifficulty,
            workersCount: workers.length,
            workers: workers.map(worker => ({
                sessionId: worker.sessionId,
                name: worker.clientName,
                bestDifficulty: worker.bestDifficulty.toFixed(2),
                hashRate: worker.hashRate,
                startTime: worker.startTime,
                lastSeen: worker.updatedAt
            }))
        }
    }

    @Get(CLIENT_ROUTES.chart)
    async getClientInfoChart(@Param('address') address: string): Promise<ChartPoint[]> {
        const chartData = await this.clientStatisticsService.getChartDataForAddress(address);
        return chartData;
    }

    @Get(CLIENT_ROUTES.group)
    async getWorkerGroupInfo(@Param('address') address: string, @Param('workerName') workerName: string): Promise<WorkerGroupInfo> {

        const workers = await this.clientService.getByName(address, workerName);

        const bestDifficulty = workers.reduce((pre, cur) => {
            if (cur.bestDifficulty > pre) {
                return cur.bestDifficulty;
            }
            return pre;
        }, 0);

        const chartData = await this.clientStatisticsService.getChartDataForGroup(address, workerName);
        return {

            name: workerName,
            bestDifficulty: Math.floor(bestDifficulty),
            chartData: chartData,

        }
    }

    @Get(CLIENT_ROUTES.worker)
    async getWorkerInfo(@Param('address') address: string, @Param('workerName') workerName: string, @Param('sessionId') sessionId: string): Promise<WorkerInfo<Date>> {

        const worker = await this.clientService.getBySessionId(address, workerName, sessionId);
        if (worker == null) {
            throw new NotFoundException('Worker session not found');
        }
        const chartData = await this.clientStatisticsService.getChartDataForSession(worker.address, worker.clientName, worker.sessionId);

        return {
            sessionId: worker.sessionId,
            name: worker.clientName,
            bestDifficulty: Math.floor(worker.bestDifficulty),
            chartData: chartData,
            startTime: worker.startTime
        }
    }
}
