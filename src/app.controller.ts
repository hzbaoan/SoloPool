import { CACHE_MANAGER } from './cache';
import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import type { Cache } from './cache';
import { firstValueFrom, timeout } from 'rxjs';
import { API_ROUTES, DEFAULT_STRATUM_PORT, POOL_NAME } from '@solo-pool/shared';
import type { BitcoinNetwork, ChartPoint, DashboardConfig, NetworkInfo, PoolInfo, SiteInfo } from '@solo-pool/shared';

import { MinerStatisticsService } from './ORM/miner-statistics/miner-statistics.service';
import { BlocksService } from './ORM/blocks/blocks.service';
import { ClientStatisticsService } from './ORM/client-statistics/client-statistics.service';
import { ClientService } from './ORM/client/client.service';
import { BitcoinRpcService } from './services/bitcoin-rpc.service';

@Controller()
export class AppController {

  private uptime = new Date();

  constructor(
    @Inject(CACHE_MANAGER) private readonly cacheManager: Cache,
    private readonly clientService: ClientService,
    private readonly clientStatisticsService: ClientStatisticsService,
    private readonly blocksService: BlocksService,
    private readonly bitcoinRpcService: BitcoinRpcService,
    private readonly minerStatisticsService: MinerStatisticsService,
  ) { }

  private async miningInfo() {
    try {
      return await firstValueFrom(this.bitcoinRpcService.newBlock$.pipe(timeout({ first: 5000 })));
    } catch {
      throw new ServiceUnavailableException('Bitcoin RPC is not ready');
    }
  }

  @Get(API_ROUTES.config)
  public config(): DashboardConfig {
    return {
      name: POOL_NAME,
      network: (process.env.NETWORK || 'mainnet') as BitcoinNetwork,
      stratumPort: Number(process.env.STRATUM_PORT ?? DEFAULT_STRATUM_PORT),
      stratumPublicUrl: process.env.STRATUM_PUBLIC_URL?.trim() || null,
    };
  }

  @Get(API_ROUTES.info)
  public async info(): Promise<SiteInfo<Date>> {


    const CACHE_KEY = 'SITE_INFO';
    const cachedResult = await this.cacheManager.get<SiteInfo<Date>>(CACHE_KEY);

    if (cachedResult != null) {
      return { ...cachedResult, blockData: await this.blocksService.getFoundBlocks() };
    }


    const blockData = await this.blocksService.getFoundBlocks();
    const userAgents = await this.clientService.getUserAgents();
    const highScores = await this.minerStatisticsService.getHighScores();

    const data = {
      blockData,
      userAgents,
      highScores,
      uptime: this.uptime
    };

    //1 min
    await this.cacheManager.set(CACHE_KEY, data, 1 * 60 * 1000);

    return data;

  }

  @Get(API_ROUTES.pool)
  public async pool(): Promise<PoolInfo> {

    const CACHE_KEY = 'POOL_INFO';
    const cachedResult = await this.cacheManager.get<PoolInfo>(CACHE_KEY);

    if (cachedResult != null) {
      return { ...cachedResult, blocksFound: await this.blocksService.getFoundBlocks() };
    }


    const userAgents = await this.clientService.getUserAgents();
    const totalHashRate = userAgents.reduce((acc, userAgent) => acc + Number(userAgent.totalHashRate), 0);
    const totalMiners = userAgents.reduce((acc, userAgent) => acc + Number(userAgent.count), 0);
    const blockHeight = (await this.miningInfo()).blocks;
    const blocksFound = await this.blocksService.getFoundBlocks();

    const data = {
      totalHashRate,
      blockHeight,
      totalMiners,
      blocksFound
    }

    //5 min
    await this.cacheManager.set(CACHE_KEY, data, 5 * 60 * 1000);

    return data;
  }

  @Get(API_ROUTES.network)
  public async network(): Promise<NetworkInfo> {
    const miningInfo = await this.miningInfo();
    return miningInfo;
  }

  @Get(API_ROUTES.infoChart)
  public async infoChart(): Promise<ChartPoint[]> {


    const CACHE_KEY = 'SITE_HASHRATE_GRAPH';
    const cachedResult = await this.cacheManager.get<ChartPoint[]>(CACHE_KEY);

    if (cachedResult != null) {
      return cachedResult;
    }

    const chartData = await this.clientStatisticsService.getChartDataForSite();

    //10 min
    await this.cacheManager.set(CACHE_KEY, chartData, 10 * 60 * 1000);

    return chartData;


  }

}
