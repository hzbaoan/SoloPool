import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ClientStatisticsService } from '../ORM/client-statistics/client-statistics.service';
import { ClientService } from '../ORM/client/client.service';
import { BlocksService } from '../ORM/blocks/blocks.service';
import { BitcoinRpcService } from './bitcoin-rpc.service';

@Injectable()
export class AppService implements OnModuleInit, OnModuleDestroy {
    private readonly timers: NodeJS.Timeout[] = [];
    constructor(private readonly clientStatisticsService: ClientStatisticsService,
        private readonly clientService: ClientService, private readonly dataSource: DataSource,
        private readonly blocks: BlocksService, private readonly rpc: BitcoinRpcService) {}

    async onModuleInit() {
        this.blocks.monitor(this.rpc);
        await this.dataSource.query('PRAGMA synchronous = NORMAL;');
        this.timers.push(setInterval(() => {
            void this.deleteOldStatistics().catch(error => console.error('Statistics cleanup:', error.message));
        }, 3600000));
        this.timers.push(setInterval(() => {
            void this.clientService.killDeadClients().catch(error => console.error('Client cleanup:', error.message));
        }, 300000));
    }

    onModuleDestroy() { this.timers.forEach(clearInterval); }

    private async deleteOldStatistics() {
        await this.clientStatisticsService.deleteOldStatistics();
        await this.clientService.deleteOldClients();
    }
}
