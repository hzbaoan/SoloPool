import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { MinerStatisticsEntity } from './miner-statistics.entity';
import { MinerStatisticsService } from './miner-statistics.service';



@Global()
@Module({
    imports: [TypeOrmModule.forFeature([MinerStatisticsEntity])],
    providers: [MinerStatisticsService],
    exports: [TypeOrmModule, MinerStatisticsService],
})
export class MinerStatisticsModule { }
