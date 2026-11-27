import { firstValueFrom, ReplaySubject } from 'rxjs';
import { MockRecording1 } from '../models/MockRecording1';
import { StratumV1JobsService } from '../../src/services/stratum-v1-jobs.service';
import { BitcoinRpcService } from '../../src/services/bitcoin-rpc.service';

export async function miningFixture() {
    const templates = new ReplaySubject<typeof MockRecording1.BLOCK_TEMPLATE>(1);
    const rpc = { blockTemplate$: templates.asObservable() };
    const jobs = new StratumV1JobsService(rpc as unknown as BitcoinRpcService);
    templates.next(MockRecording1.BLOCK_TEMPLATE);
    const template = await firstValueFrom(jobs.newMiningJob$);
    return { template, jobs, rpc, templates };
}
