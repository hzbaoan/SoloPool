import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Server, type Socket } from 'node:net';
import { DEFAULT_STRATUM_PORT } from '@solo-pool/shared';
import { StratumV1Client } from '../models/StratumV1Client';
import { MinerStatisticsService } from '../ORM/miner-statistics/miner-statistics.service';
import { ClientStatisticsService } from '../ORM/client-statistics/client-statistics.service';
import { ClientService } from '../ORM/client/client.service';
import { BitcoinBlockSubmitService } from './bitcoin-block-submit.service';
import { StratumV1JobsService } from './stratum-v1-jobs.service';
import { PoolLogger } from '../utils/pool-logger';

@Injectable()
export class StratumV1Service implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new PoolLogger('stratum');
    private server: Server;
    private readonly clients = new Set<StratumV1Client>();
    get isListening(): boolean { return !!this.server?.listening; }

    constructor(
        private readonly blockSubmitter: BitcoinBlockSubmitService,
        private readonly clientService: ClientService,
        private readonly clientStatisticsService: ClientStatisticsService,
        private readonly configService: ConfigService,
        private readonly stratumV1JobsService: StratumV1JobsService,
        private readonly minerStatisticsService: MinerStatisticsService,
    ) {}

    async onModuleInit() {
        await this.clientService.deleteAll();
        this.server = new Server(socket => this.accept(socket));
        this.server.maxConnections = Number(this.configService.get('STRATUM_MAX_CONNECTIONS') || 10000);
        await new Promise<void>((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(Number(this.configService.get('STRATUM_PORT') || DEFAULT_STRATUM_PORT),
                this.configService.get('STRATUM_HOST') || '0.0.0.0', () => {
                    this.server.removeListener('error', reject);
                    this.server.on('error', error => this.logger.error('server_error', { error: error.message }));
                    resolve();
                });
        });
        this.logger.info('stratum_listening', { host: this.configService.get('STRATUM_HOST') || '0.0.0.0',
            port: Number(this.configService.get('STRATUM_PORT') || DEFAULT_STRATUM_PORT),
            max_connections: this.server.maxConnections, idle_timeout_ms: 300000 });
    }

    private accept(socket: Socket) {
        socket.setTimeout(300000);
        socket.setNoDelay(true);
        socket.setKeepAlive(true, 60000);
        const client = new StratumV1Client(socket, this.stratumV1JobsService, this.blockSubmitter,
            this.clientService, this.clientStatisticsService,
            this.configService, this.minerStatisticsService);
        this.clients.add(client);
        this.logger.info('miner_connected', { peer: socket.remoteAddress, port: socket.remotePort, connections: this.clients.size });
        socket.on('close', () => {
            this.clients.delete(client);
            void client.destroy().catch(error => this.logger.error('client_cleanup_failed', { error: error.message }));
        });
        socket.on('timeout', () => { client.noteDisconnect('idle_timeout'); socket.destroy(); });
        socket.on('error', error => { client.noteDisconnect('socket_error', error.message); socket.destroy(); });
    }

    async onModuleDestroy() {
        const clients = [...this.clients];
        for (const client of clients) { client.noteDisconnect('server_shutdown'); client.socket.destroy(); }
        await Promise.all(clients.map(client => client.destroy()));
        if (this.server?.listening) await new Promise<void>(resolve => this.server.close(() => resolve()));
    }
}
