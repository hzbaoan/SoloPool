import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BehaviorSubject, filter, ReplaySubject, shareReplay } from 'rxjs';
import * as zmq from 'zeromq';
import type { IBlockTemplate } from '../models/bitcoin-rpc/IBlockTemplate';
import type { IMiningInfo } from '../models/bitcoin-rpc/IMiningInfo';
import { BitcoinRpcClient } from './bitcoin-rpc-client';
import { validateBitcoinBlockTemplate } from './bitcoin-block-template';
import { PoolLogger } from '../utils/pool-logger';

const RULES = ['segwit'];
const CHAINS = { mainnet: 'main', bitcoin: 'main', testnet: 'test', regtest: 'regtest' };
const GENESIS = {
    main: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
    test: '000000000933ea01ad0ee984209779baaec3ced90fa3f408719526f8d77f4943',
    regtest: '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
};

@Injectable()
export class BitcoinRpcService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new PoolLogger('rpc');
    private client: BitcoinRpcClient;
    private readonly blocks = new BehaviorSubject<IMiningInfo>(undefined);
    public readonly newBlock$ = this.blocks.pipe(filter(Boolean), shareReplay({ refCount: true, bufferSize: 1 }));
    private readonly templates = new ReplaySubject<IBlockTemplate>(1);
    public readonly blockTemplate$ = this.templates.asObservable();
    private readonly refreshAgain = { value: false };
    private queuedRefreshSource?: string;
    private refreshPromise: Promise<IBlockTemplate | undefined>;
    private longpollId: string;
    private zmqSocket?: zmq.Subscriber;
    private zmqDebounce: NodeJS.Timeout;
    private nextZmqRefreshAt = 0;
    private stopped = false;
    private previousTip: string;
    private readonly rpcTimeoutMs: number;
    private readonly longpollTimeoutMs: number;
    private longpollSupported = true;
    private hasPublishedTemplate = false;
    private requestSequence = 0;
    private lastPublishedSequence = 0;
    private readonly availability = new BehaviorSubject(false);
    public readonly availability$ = this.availability.asObservable();
    private lastTemplateAt = 0;
    private lastFailure?: string;
    private networkLogged = false;
    private readonly delays = new Map<NodeJS.Timeout, () => void>();
    get isReady(): boolean {
        return !this.stopped && this.availability.value &&
            Date.now() - this.lastTemplateAt <= this.longpollTimeoutMs + 15000;
    }

    private unavailable(error: unknown): void {
        if (this.availability.value) this.logger.warn('mining_unavailable', {
            error: error instanceof Error ? error.message : String(error),
        });
        this.lastFailure = error instanceof Error ? error.message : String(error);
        this.availability.next(false);
    }

    private async verifyNetwork(): Promise<void> {
        const network = (this.configService.get<string>('NETWORK') || 'mainnet').toLowerCase();
        const expected = CHAINS[network];
        const info = await this.client.getblockchaininfo();
        if (!expected || info.chain !== expected) throw new Error(`Bitcoin network mismatch: expected ${expected}, received ${info.chain}`);
        const genesis = await this.client.getblockhash(0);
        if (genesis !== GENESIS[expected]) throw new Error('Bitcoin genesis does not match NETWORK');
        // Core reports IBD for a fresh regtest node because its genesis timestamp
        // is old. Permit that state only at height zero and only after the chain
        // and genesis checks above establish that this is the configured regtest.
        if (info.initialblockdownload && !(network === 'regtest' && info.blocks === 0)) {
            throw new Error('Bitcoin Core is in initial block download');
        }
        if (!this.networkLogged) {
            this.networkLogged = true;
            this.logger.info('chain_verified', { network, chain: info.chain, blocks: info.blocks,
                headers: info.headers, ibd: info.initialblockdownload });
        }
    }

    public async readiness(): Promise<{ ready: boolean; reason?: string }> {
        try {
            await this.verifyNetwork();
            if (!this.isReady) return { ready: false, reason: this.lastFailure || 'No current mining template' };
            return { ready: true };
        } catch (error) {
            this.unavailable(error);
            return { ready: false, reason: this.lastFailure };
        }
    }

    constructor(private readonly configService: ConfigService) {
        this.rpcTimeoutMs = this.numberConfig('BITCOIN_RPC_TIMEOUT', 10000, 1000, 120000);
        this.longpollTimeoutMs = this.numberConfig('BITCOIN_LONGPOLL_TIMEOUT_MS', 90000, 10000, 600000);
    }

    async onModuleInit() {
        this.client = new BitcoinRpcClient({
            url: this.configService.get('BITCOIN_RPC_URL') || 'http://127.0.0.1',
            port: Number(this.configService.get('BITCOIN_RPC_PORT') || 8332),
            timeout: this.rpcTimeoutMs, user: this.configService.get('BITCOIN_RPC_USER'),
            pass: this.configService.get('BITCOIN_RPC_PASSWORD'), cookieFile: this.configService.get('BITCOIN_RPC_COOKIEFILE'),
        });
        this.startZmq();
        // Startup fetch is one-shot; the longpoll loop retries with backoff if Core
        // is still starting, and then waits on Core's longpollid instead of polling.
        await this.refreshBlockTemplate('startup');
        void this.runLongpoll();
    }

    onModuleDestroy() {
        this.stopped = true;
        this.availability.next(false);
        this.availability.complete();
        for (const [timer, resolve] of this.delays) { clearTimeout(timer); resolve(); }
        this.delays.clear();
        clearTimeout(this.zmqDebounce);
        this.zmqSocket?.close();
        this.zmqSocket = undefined;
        this.templates.complete();
        this.blocks.complete();
        this.client?.close();
    }

    private numberConfig(name: string, fallback: number, min: number, max: number): number {
        const raw = this.configService.get<string | number>(name);
        if (raw === undefined || raw === null || raw === '') return fallback;
        const value = Number(raw);
        if (!Number.isInteger(value) || value < min || value > max) {
            throw new Error(`${name} must be an integer between ${min} and ${max}`);
        }
        return value;
    }

    private startZmq() {
        const endpoint = (this.configService.get<string>('BITCOIN_ZMQ_HASHBLOCK_URL') ||
            this.configService.get<string>('BITCOIN_ZMQ_HOST'))?.trim();
        if (!endpoint) return;
        const socket = new zmq.Subscriber();
        socket.connect(endpoint);
        socket.subscribe('hashblock');
        this.logger.info('zmq_subscribed', { topic: 'hashblock' });
        this.zmqSocket = socket;
        void this.listenForTemplateEvents(socket);
    }

    private async listenForTemplateEvents(socket: zmq.Subscriber) {
        try {
            for await (const frames of socket) {
                if (this.stopped) return;
                if (frames.length === 3 && frames[0].toString('utf8') === 'hashblock' &&
                    frames[1].length === 32 && frames[2].length === 4) {
                    this.logger.info('block_notification', { source: 'zmq_hashblock',
                        hash: Buffer.from(frames[1]).reverse().toString('hex'), sequence: frames[2].readUInt32LE(0),
                        action: this.zmqDebounce ? 'coalesced' : 'schedule_template_refresh' });
                    this.scheduleTemplateRefresh();
                }
            }
        } catch (error) {
            if (!this.stopped) this.logger.error('zmq_listener_failed', { error: error.message });
        }
    }

    private scheduleTemplateRefresh() {
        if (this.stopped) return;
        if (this.zmqDebounce) return;
        const minInterval = this.numberConfig('BITCOIN_GBT_EVENT_MIN_INTERVAL_MS', 250, 25, 10000);
        const delay = Math.max(10, this.nextZmqRefreshAt - Date.now());
        this.zmqDebounce = setTimeout(() => {
            this.zmqDebounce = undefined;
            this.nextZmqRefreshAt = Date.now() + minInterval;
            void this.refreshBlockTemplate('ZMQ hashblock');
        }, delay);
    }

    private async runLongpoll() {
        let backoffMs = 500;
        while (!this.stopped && this.longpollSupported) {
            const id = this.longpollId;
            if (!id) {
                if (this.hasPublishedTemplate) {
                    this.longpollSupported = false;
                    this.logger.warn('longpoll_disabled', { reason: 'missing_longpollid', action: 'configure_zmq' });
                    return;
                }
                await this.delay(backoffMs);
                if (this.stopped) return;
                await this.refreshBlockTemplate('longpoll startup retry');
                backoffMs = Math.min(backoffMs * 2, 30000);
                continue;
            }
            try {
                const sequence = ++this.requestSequence;
                const template = await this.client.getblocktemplate({ template_request: {
                    rules: RULES, longpollid: id,
                } }, this.longpollTimeoutMs);
                if (this.stopped) return;
                await this.verifyNetwork();
                backoffMs = 500;
                this.publishTemplate(template, sequence, 'longpoll');
                // Some compatible RPC proxies ignore longpollid and return at once.
                // Avoid a hot loop; an actual Core longpoll blocks until its ID changes.
                if (this.longpollId === id) await this.delay(250);
            } catch (error) {
                if (this.stopped) return;
                // An idle longpoll reaching its deadline does not mean Core is unavailable.
                // Verify through a direct request before withholding mining work.
                if (error?.message?.includes('timed out')) {
                    await this.refreshBlockTemplate('longpoll deadline');
                    continue;
                }
                this.unavailable(error);
                this.longpollId = undefined;
                this.hasPublishedTemplate = false;
                if (error?.code === -32601) {
                    this.longpollSupported = false;
                    this.logger.error('longpoll_disabled', { reason: 'unsupported_by_rpc_proxy', action: 'use_zmq' });
                    return;
                }
                this.logger.error('longpoll_failed', { error: error.message, retry_ms: backoffMs });
                await this.delay(backoffMs);
                backoffMs = Math.min(backoffMs * 2, 30000);
                // Recover an expired/unknown longpoll ID with a fresh direct template.
                if (error?.code === -8 || error?.code === -10 || error?.code === -32600) {
                    this.longpollId = undefined;
                    await this.refreshBlockTemplate('longpoll recovery');
                }
            }
        }
    }

    private delay(ms: number): Promise<void> {
        return new Promise(resolve => {
            const timer = setTimeout(() => { this.delays.delete(timer); resolve(); }, ms);
            this.delays.set(timer, resolve);
            if (this.stopped) { clearTimeout(timer); resolve(); }
        });
    }

    /** Coalesce bursts while retaining one follow-up fetch if another event arrives mid-request. */
    public refreshBlockTemplate(reason = 'direct'): Promise<IBlockTemplate | undefined> {
        if (this.stopped || !this.client) return Promise.resolve(undefined);
        if (this.refreshPromise) {
            this.refreshAgain.value = true;
            this.queuedRefreshSource = reason;
            this.logger.debug('template_refresh_coalesced', { source: reason });
            return this.refreshPromise;
        }
        this.refreshPromise = (async () => {
            let latest: IBlockTemplate;
            let source = reason;
            do {
                this.refreshAgain.value = false;
                this.queuedRefreshSource = undefined;
                const started = Date.now();
                try {
                    await this.verifyNetwork();
                    const sequence = ++this.requestSequence;
                    const received = await this.client.getblocktemplate({ template_request: { rules: RULES } }, this.rpcTimeoutMs);
                    if (this.stopped) return undefined;
                    this.publishTemplate(received, sequence, source.toLowerCase().replace(/[^a-z0-9]+/g, '_'));
                    this.logger.debug('template_refresh_complete', { source, sequence, height: received.height,
                        duration_ms: Date.now() - started });
                    latest = received;
                } catch (error) {
                    this.unavailable(error);
                    this.logger.error('template_refresh_failed', { source, error: error.message,
                        duration_ms: Date.now() - started });
                    return latest;
                }
                source = this.queuedRefreshSource || source;
            } while (this.refreshAgain.value && !this.stopped);
            return latest;
        })().finally(() => { this.refreshPromise = undefined; });
        return this.refreshPromise;
    }

    private publishTemplate(template: IBlockTemplate, sequence = ++this.requestSequence, source = 'direct') {
        if (this.stopped) return;
        if (sequence < this.lastPublishedSequence) {
            this.logger.debug('template_response_ignored', { reason: 'older_request', source, sequence,
                latest_sequence: this.lastPublishedSequence, height: template.height });
            return;
        }
        this.lastPublishedSequence = sequence;
        try {
            validateBitcoinBlockTemplate(template, this.configService.get<string>('NETWORK') || 'mainnet');
        } catch (error) {
            this.unavailable(error);
            throw error;
        }
        this.longpollId = template.longpollid || this.longpollId;
        this.hasPublishedTemplate = true;
        this.lastTemplateAt = Date.now();
        this.lastFailure = undefined;
        if (!this.availability.value) this.logger.info('mining_available', { source, height: template.height });
        this.availability.next(true);
        this.templates.next({ ...template, refreshSource: source });
        if (template.previousblockhash !== this.previousTip) {
            this.previousTip = template.previousblockhash;
            void this.emitMiningInfo();
        }
    }

    private async emitMiningInfo() {
        try {
            const info = await this.client.getmininginfo();
            if (!this.stopped) this.blocks.next(info);
        } catch (error) {
            if (!this.stopped) this.logger.error('mining_info_failed', { error: error.message });
        }
    }

    public async getBlockHeader(hash: string): Promise<string> {
        return this.client.getblockheader(hash, 3000);
    }
    public async getBlockStatus(hash: string): Promise<{ hash: string; height: number; confirmations: number }> {
        return this.client.getblockstatus(hash);
    }

    /** Bitcoin Core returns null only when the candidate was accepted. */
    public async SUBMIT_BLOCK(hexdata: string): Promise<string | null> {
        try {
            await this.verifyNetwork();
            const response = await this.client.submitblock({ hexdata });
            this.logger.debug('submitblock_response', { result: response === null ? 'accepted' : response });
            return response;
        } catch (error) {
            this.logger.error('submitblock_failed', { error: error instanceof Error ? error.message : String(error) });
            throw error;
        }
    }
}
