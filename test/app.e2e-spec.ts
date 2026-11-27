import { Test } from '@nestjs/testing';
import { CACHE_MANAGER } from '../src/cache';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { of } from 'rxjs';
import { API_PREFIX } from '@solo-pool/shared';
import { AppController } from '../src/app.controller';
import { ClientService } from '../src/ORM/client/client.service';
import { ClientStatisticsService } from '../src/ORM/client-statistics/client-statistics.service';
import { BlocksService } from '../src/ORM/blocks/blocks.service';
import { MinerStatisticsService } from '../src/ORM/miner-statistics/miner-statistics.service';
import { BitcoinRpcService } from '../src/services/bitcoin-rpc.service';

describe('solo HTTP API', () => {
    let app: NestFastifyApplication;
    const configKeys = ['STRATUM_PORT', 'NETWORK', 'STRATUM_HOST', 'STRATUM_PUBLIC_URL'];
    let previousConfig: Record<string, string | undefined>;
    beforeEach(() => {
        previousConfig = Object.fromEntries(configKeys.map(key => [key, process.env[key]]));
        process.env.STRATUM_PORT = '4444';
        process.env.NETWORK = 'regtest';
        process.env.STRATUM_HOST = '0.0.0.0';
        delete process.env.STRATUM_PUBLIC_URL;
    });
    afterEach(() => {
        for (const key of configKeys) {
            if (previousConfig[key] === undefined) delete process.env[key];
            else process.env[key] = previousConfig[key];
        }
    });
    beforeAll(async () => {
        const module = await Test.createTestingModule({ controllers: [AppController], providers: [
            { provide: CACHE_MANAGER, useValue: { get: jest.fn(), set: jest.fn() } },
            { provide: ClientService, useValue: { getUserAgents: jest.fn().mockResolvedValue([]) } },
            { provide: ClientStatisticsService, useValue: { getChartDataForSite: jest.fn().mockResolvedValue([]) } },
            { provide: BlocksService, useValue: { getFoundBlocks: jest.fn().mockResolvedValue([]) } },
            { provide: MinerStatisticsService, useValue: { getHighScores: jest.fn().mockResolvedValue([]) } },
            { provide: BitcoinRpcService, useValue: { newBlock$: of({ blocks: 0 }) } },
        ] }).compile();
        app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
        app.setGlobalPrefix(API_PREFIX);
        await app.init();
        await app.getHttpAdapter().getInstance().ready();
    });
    afterAll(async () => { await app.close(); });

    it('serves the pool config with the public connection hint hidden by default', async () => {
        const response = await app.inject('/api/config');
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({
            name: 'Solo Pool', network: 'regtest', stratumPort: 4444, stratumPublicUrl: null,
        });
    });

    it.each(['', ' \t '])('hides the connection hint for a blank public URL: %p', async value => {
        process.env.STRATUM_PUBLIC_URL = value;
        const response = await app.inject('/api/config');
        expect(response.json().stratumPublicUrl).toBeNull();
    });

    it.each([
        'stratum+tcp://mine.example.com:4333',
        'stratum+tcp://192.168.1.10:3333',
        'stratum+tcp://[2001:db8::1]:4333',
    ])('publishes an explicit public endpoint independently of the listener: %s', async url => {
        process.env.STRATUM_PUBLIC_URL = ` ${url} `;
        const response = await app.inject('/api/config');
        expect(response.json()).toEqual({
            name: 'Solo Pool', network: 'regtest', stratumPort: 4444, stratumPublicUrl: url,
        });
        expect(process.env.STRATUM_HOST).toBe('0.0.0.0');
        expect(process.env.STRATUM_PORT).toBe('4444');
    });

    it('serves solo pool metrics without a pool charge field', async () => {
        const response = await app.inject({ method: 'GET', url: '/api/pool' });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ totalHashRate: 0, blockHeight: 0, totalMiners: 0, blocksFound: [] });
    });
    it('serves network and chart data', async () => {
        expect((await app.inject('/api/network')).json()).toEqual({ blocks: 0 });
        expect((await app.inject('/api/info/chart')).json()).toEqual([]);
    });
    it.each(['/api/address/settings', '/api/external-share'])('removes obsolete endpoint %s', async url => {
        expect((await app.inject({ method: 'PATCH', url })).statusCode).toBe(404);
    });
});
