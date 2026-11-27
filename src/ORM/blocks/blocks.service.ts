import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import type { FoundBlock } from '@solo-pool/shared';
import * as bitcoin from 'bitcoinjs-lib';
import type { Subscription } from 'rxjs';
import { BitcoinRpcService } from '../../services/bitcoin-rpc.service';

import { BlocksEntity } from './blocks.entity';


@Injectable()
export class BlocksService implements OnModuleDestroy {
    private rpc?: BitcoinRpcService;
    private subscription?: Subscription;
    private refresh?: Promise<void>;
    private refreshAgain = false;
    private tip?: string;
    private refreshedTip?: string;
    private stopped = false;

    monitor(rpc: BitcoinRpcService): void {
        this.rpc = rpc;
        this.tip = undefined;
        this.refreshedTip = undefined;
        this.subscription?.unsubscribe();
        this.subscription = rpc.blockTemplate$.subscribe(template => {
            const changed = template.previousblockhash !== this.tip;
            this.tip = template.previousblockhash;
            if (this.refresh) {
                if (changed) this.refreshAgain = true;
                return;
            }
            // Mempool updates and dashboard reads cannot change confirmations.
            if (this.tip && this.refreshedTip === this.tip) return;
            void this.refreshStatuses().catch(error => console.error('Block status refresh:', error.message));
        });
    }

    async onModuleDestroy() {
        this.stopped = true;
        this.subscription?.unsubscribe();
        await this.refresh?.catch(() => undefined);
    }

    constructor(
        @InjectRepository(BlocksEntity)
        private blocksRepository: Repository<BlocksEntity>,
    ) {

    }


    public async save(block: Partial<BlocksEntity>) {
        // A timeout may be followed by Core's "duplicate", or recovery after a
        // crash between the database write and deletion of the pending file.
        if (block.blockData && await this.blocksRepository.existsBy({ blockData: block.blockData })) return false;
        const parsed = bitcoin.Block.fromHex(block.blockData);
        const record = { ...block, hash: parsed.getId(), rewardSatoshis: safeOutputSum(parsed.transactions[0].outs),
            confirmations: 0, status: 'accepted' };
        if (this.rpc) {
            try {
                const status = await this.rpc.getBlockStatus(record.hash);
                Object.assign(record, this.chainStatus(status.confirmations));
            } catch { /* Preserve an explicitly unconfirmed record until Core recovers. */ }
        }
        await this.blocksRepository.save(record);
        this.refreshedTip = undefined;
        if (this.refresh) this.refreshAgain = true;
        return true;
    }

    public async getFoundBlocks(): Promise<FoundBlock[]> {
        if (this.refresh || !this.tip || this.refreshedTip !== this.tip) {
            await this.refreshStatuses().catch(error => console.error('Block status unavailable:', error.message));
        }
        return await this.blocksRepository.find({
            select: {
                height: true,
                minerAddress: true,
                worker: true,
                sessionId: true,
                hash: true, confirmations: true, status: true, rewardSatoshis: true,
            },
            order: { height: 'DESC', id: 'DESC' },
            take: 100,
        }) as FoundBlock[];
    }

    private chainStatus(confirmations: number): { confirmations: number; status: FoundBlock['status'] } {
        // At depth 100 the coinbase can be spent in the next block, matching Core.
        return { confirmations, status: confirmations < 0 ? 'orphaned' : confirmations >= 100 ? 'mature' :
            confirmations > 0 ? 'active' : 'accepted' };
    }

    public refreshStatuses(): Promise<void> {
        if (!this.rpc || this.stopped) return Promise.resolve();
        if (this.refresh) return this.refresh;
        this.refresh = (async () => {
            do {
                this.refreshAgain = false;
                // A failed, partially written scan must not retain an older tip's cache key.
                this.refreshedTip = undefined;
                const tip = this.tip;
                const records = await this.blocksRepository.find({
                    select: { id: true, hash: true, confirmations: true, status: true, rewardSatoshis: true },
                });
                for (const record of records) {
                    let hash = record.hash;
                    let rewardSatoshis = record.rewardSatoshis;
                    if (!hash || rewardSatoshis == null) {
                        const storedBlock = await this.blocksRepository.findOne({
                            select: { blockData: true }, where: { id: record.id },
                        });
                        if (!storedBlock) continue;
                        const block = bitcoin.Block.fromHex(storedBlock.blockData);
                        hash ||= block.getId();
                        rewardSatoshis ??= safeOutputSum(block.transactions[0].outs);
                    }
                    try {
                        const header = await this.rpc.getBlockStatus(hash);
                        const state = this.chainStatus(header.confirmations);
                        if (record.hash !== hash || record.status !== state.status || record.confirmations !== state.confirmations ||
                            record.rewardSatoshis !== rewardSatoshis) {
                            await this.blocksRepository.update(record.id, { hash, rewardSatoshis, ...state });
                        }
                    } catch (error) {
                        if (error.code !== -5) throw error;
                        if (record.hash !== hash || record.rewardSatoshis !== rewardSatoshis ||
                            record.status !== 'accepted' || record.confirmations !== 0) {
                            await this.blocksRepository.update(record.id, { hash, rewardSatoshis, status: 'accepted', confirmations: 0 });
                        }
                    }
                }
                this.refreshedTip = tip;
            } while (this.refreshAgain && !this.stopped);
        })().finally(() => { this.refresh = undefined; });
        return this.refresh;
    }

}

function safeOutputSum(outputs: { value: bigint }[]): number {
  const total = outputs.reduce((sum, output) => sum + output.value, 0n);
  if (total < 0n || total > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Unsafe block reward amount');
  return Number(total);
}
