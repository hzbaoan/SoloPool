import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BitcoinRpcService } from '../services/bitcoin-rpc.service';
import { BitcoinBlockSubmitService } from '../services/bitcoin-block-submit.service';
import { StratumV1JobsService } from '../services/stratum-v1-jobs.service';
import { StratumV1Service } from '../services/stratum-v1.service';

@Controller('health')
export class HealthController {
    constructor(private readonly rpc: BitcoinRpcService, private readonly submitter: BitcoinBlockSubmitService,
        private readonly jobs: StratumV1JobsService, private readonly stratum: StratumV1Service,
        private readonly database: DataSource) {}

    @Get('live')
    live() { return { live: true }; }

    @Get('ready')
    async ready() {
        const [rpc, storage, database] = await Promise.all([
            this.rpc.readiness(), this.submitter.readiness(),
            this.database.query('SELECT 1').then(() => true, () => false),
        ]);
        const ready = rpc.ready && storage.ready && database && this.jobs.isReady && this.stratum.isListening;
        if (!ready) throw new ServiceUnavailableException({ ready: false, rpc: rpc.ready, storage: storage.ready,
            database, template: this.jobs.isReady, stratum: this.stratum.isListening,
            reason: rpc.reason || storage.reason });
        return { ready: true };
    }
}
