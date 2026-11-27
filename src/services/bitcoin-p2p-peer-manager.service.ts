import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { promises as fs } from 'node:fs';
import { setMaxListeners } from 'node:events';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Subscription } from 'rxjs';
import { normalizeUuid } from '../utils/uuid';
import { normalizeStateJsonProperties, parseStateJson } from '../utils/state-json';
import { BitcoinP2pFastService } from './bitcoin-p2p-fast.service';
import { type AutoPeerCandidate, P2pAddressDiscovery } from './bitcoin-p2p-address-discovery';
import { PoolLogger } from '../utils/pool-logger';
import { isIpv6PeerEndpoint, normalizeConfiguredPeer, normalizeManagedPeer } from './bitcoin-p2p-endpoint';

const MAX_PEERS = 128;
const RETRY_LIMIT_MS = 60_000;

export interface P2pFastAutoSettings {
    enabled: boolean;
    targetPeers: number;
    inactiveHours: number;
    enableIpv6: boolean;
    fixedInactiveHours: number;
}

export interface P2pFastPeerSnapshot {
    peer: string;
    isManaged: boolean;
    isConfigured: boolean;
    isAuto: boolean;
    isActive: boolean;
    state: string;
    tcpPingMs: number | null;
    pingSamples: number;
    fastBlockCount: number;
    connectionCount: number;
    reconnectCount: number;
    firstConnectedMs: number;
    connectedSinceMs: number;
    lastConnectedMs: number;
    lastError: string | null;
    probeError: string | null;
    lastFastBlockMs: number;
    autoSelectedMs: number;
    discoveryPingMs: number | null;
    fixedSinceMs: number;
    fastRank: number;
}

export interface P2pFastAutoStatus {
    settings: P2pFastAutoSettings;
    available: boolean;
    activePeers: number;
    blacklistedPeers: number;
    blacklistedPeerSample: string[];
    candidatePeers: number;
    lastDiscoveryMs: number;
    lastError: string | null;
}

interface FastHistory { peer: string; fastBlockCount: number; lastFastBlockMs: number; }
interface AutoHistory extends FastHistory { autoSelectedMs: number; }
interface FixedHistory extends FastHistory { fixedSinceMs: number; }
interface StoredState {
    settings: P2pFastAutoSettings;
    blacklistedPeers: string[];
    peerHistory: AutoHistory[];
    fixedPeerHistory: FixedHistory[];
    fixedPeers: string[];
    cooldowns?: { peer: string }[];
}

export function hasPeerBecomeInactive(lastFastBlockMs: number, selectedMs: number, nowMs: number, inactiveHours: number): boolean {
    const activity = lastFastBlockMs > 0 ? lastFastBlockMs : selectedMs;
    if (!validTimestamp(activity) || activity <= 0 || !validTimestamp(nowMs)) return true;
    return activity <= nowMs && nowMs - activity >= inactiveHours * 3_600_000;
}

function validTimestamp(value: number): boolean {
    return Number.isSafeInteger(value) && value >= 0 && value <= 253402300799999;
}

function round(value: number): number { return Math.round(value * 100) / 100; }

function comparePeerNames(left: string, right: string): number {
    const a = left.toLowerCase();
    const b = right.toLowerCase();
    return a < b ? -1 : a > b ? 1 : 0;
}

function throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    const error = new Error('P2P operation cancelled');
    error.name = 'AbortError';
    throw error;
}

function waitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal, cancellable = () => true): Promise<T> {
    if (!signal) return promise;
    try { throwIfAborted(signal); } catch (error) { return Promise.reject(error); }
    return new Promise<T>((resolve, reject) => {
        const abort = () => {
            if (!cancellable()) return;
            try { throwIfAborted(signal); } catch (error) { reject(error); }
        };
        signal.addEventListener('abort', abort, { once: true });
        promise.then(value => { signal.removeEventListener('abort', abort); resolve(value); },
            error => { signal.removeEventListener('abort', abort); reject(error); });
    });
}

function validateSettings(input: P2pFastAutoSettings): P2pFastAutoSettings {
    if (!input || typeof input.enabled !== 'boolean' || (input.enableIpv6 !== undefined && typeof input.enableIpv6 !== 'boolean')) {
        throw new RangeError('Automatic peer enabled and enableIpv6 must be booleans');
    }
    const settings: P2pFastAutoSettings = { enabled: input.enabled, targetPeers: input.targetPeers, inactiveHours: input.inactiveHours,
        enableIpv6: input.enableIpv6 ?? false, fixedInactiveHours: input.fixedInactiveHours ?? 24 };
    if (!Number.isInteger(settings.targetPeers) || settings.targetPeers < 1 || settings.targetPeers > MAX_PEERS) {
        throw new RangeError(`Automatic peer target must be 1..${MAX_PEERS}`);
    }
    for (const key of ['inactiveHours', 'fixedInactiveHours'] as const) {
        if (!Number.isInteger(settings[key]) || settings[key] < 1 || settings[key] > 168) {
            throw new RangeError(`${key} must be 1..168 hours`);
        }
    }
    return settings;
}

const STORED_PROPERTY_NAMES = [
    'settings', 'enabled', 'targetPeers', 'inactiveHours', 'enableIpv6', 'fixedInactiveHours',
    'blacklistedPeers', 'peerHistory', 'fixedPeerHistory', 'fixedPeers', 'cooldowns',
    'peer', 'fastBlockCount', 'lastFastBlockMs', 'autoSelectedMs', 'fixedSinceMs', 'retryAfterUtc',
];

class PeerRuntime {
    readonly snapshot: P2pFastPeerSnapshot;
    controller = new AbortController();
    connectionTask: Promise<void>;
    probeTask?: Promise<unknown>;
    initialProbeStarted = false;
    removalPending = false;
    retryStartedAt = 0;
    connectedStartedAt = 0;
    detachService?: () => void;

    constructor(readonly peer: string, readonly configured = false, automatic = false) {
        this.snapshot = {
            peer, isManaged: !configured && !automatic, isConfigured: configured, isAuto: automatic,
            isActive: true, state: 'connecting', tcpPingMs: null, pingSamples: 0, fastBlockCount: 0,
            connectionCount: 0, reconnectCount: 0, firstConnectedMs: 0, connectedSinceMs: 0,
            lastConnectedMs: 0, lastError: null, probeError: null, lastFastBlockMs: 0,
            autoSelectedMs: 0, discoveryPingMs: null, fixedSinceMs: 0, fastRank: 0,
        };
    }

    setState(state: string, error?: string): void {
        const now = performance.now();
        const previous = this.snapshot.state;
        if (state === 'connecting' && !this.retryStartedAt) this.retryStartedAt = now;
        if (state === 'failed' && previous === 'connected') {
            if (this.connectedStartedAt > 0 && now - this.connectedStartedAt >= RETRY_LIMIT_MS) this.retryStartedAt = 0;
            else this.retryStartedAt ||= this.connectedStartedAt || now;
        }
        if (state === 'connecting' && ['failed', 'reconnecting', 'connected'].includes(previous)) this.snapshot.reconnectCount++;
        this.snapshot.state = state;
        if (error != null) this.snapshot.lastError = error;
        else if (state === 'connected') this.snapshot.lastError = null;
        if (state === 'connected') {
            this.connectedStartedAt = now;
            this.snapshot.connectedSinceMs = this.snapshot.lastConnectedMs = Date.now();
            this.snapshot.firstConnectedMs ||= this.snapshot.lastConnectedMs;
        } else {
            this.snapshot.connectedSinceMs = 0;
            if (state === 'failed') this.connectedStartedAt = 0;
        }
    }

    reserveTimeout(now: number, hours: number): boolean {
        if (this.configured || this.removalPending) return false;
        const retryExpired = this.snapshot.state !== 'connected' && this.retryStartedAt > 0 && performance.now() - this.retryStartedAt >= RETRY_LIMIT_MS;
        const inactive = (!this.snapshot.isAuto || !this.snapshot.fastBlockCount) && hasPeerBecomeInactive(
            this.snapshot.lastFastBlockMs, this.snapshot.isAuto ? this.snapshot.autoSelectedMs : this.snapshot.fixedSinceMs, now, hours);
        if (!retryExpired && !inactive) return false;
        this.removalPending = true;
        return true;
    }

    async stop(): Promise<void> {
        this.detachService?.();
        this.detachService = undefined;
        this.controller.abort();
        await Promise.allSettled([this.connectionTask, this.probeTask].filter(Boolean));
        this.connectionTask = undefined;
        this.probeTask = undefined;
    }
}

@Injectable()
export class BitcoinP2pPeerManagerService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new PoolLogger('p2p-manager');
    public readonly managementEnabled: boolean;
    public readonly isEnabled: boolean;
    public readonly peerFilePath: string;
    private readonly stateFilePath: string;
    private readonly network: string;
    private readonly configured = new Map<string, PeerRuntime>();
    private readonly managed = new Map<string, PeerRuntime>();
    private readonly automatic = new Map<string, PeerRuntime>();
    private readonly blacklist = new Set<string>();
    private fixedPeers: string[] = [];
    private autoHistory = new Map<string, AutoHistory>();
    private fixedHistory = new Map<string, FixedHistory>();
    private settings: P2pFastAutoSettings = { enabled: true, targetPeers: 30, inactiveHours: 24, enableIpv6: false, fixedInactiveHours: 24 };
    private readonly controller = new AbortController();
    private readonly subscriptions: Subscription[] = [];
    private discovery: P2pAddressDiscovery;
    private ready?: Promise<void>;
    private initialized = false;
    private mutationTail: Promise<unknown> = Promise.resolve();
    private stopping = false;
    private dirty = false;
    private maintenanceTimer?: NodeJS.Timeout;
    private requestedMaintenance?: NodeJS.Timeout;
    private discoveryTimer?: NodeJS.Timeout;
    private refreshTask?: Promise<void>;
    private discoveryRequested = false;
    private candidateCount = 0;
    private lastDiscoveryMs = 0;
    private discoveryError: string | null = null;
    private mirroredPeers?: string;

    constructor(config: ConfigService, private readonly transport: BitcoinP2pFastService) {
        setMaxListeners(0, this.controller.signal);
        const uuid = String(config.get<string>('P2P_FAST_PEER_UUID') ?? config.get<string>('p2p_fast_peer_uuid') ?? '').trim();
        const normalizedUuid = normalizeUuid(uuid);
        if (uuid && !normalizedUuid) throw new Error('p2p_fast_peer_uuid must be a UUID when configured');
        this.managementEnabled = normalizedUuid !== null;
        this.network = (config.get<string>('NETWORK') || 'mainnet').toLowerCase();
        const dataDir = resolve(config.get<string>('P2P_FAST_DATA_DIR') || dirname(config.get<string>('DATABASE_PATH') || './DB/solo-pool.sqlite'));
        this.peerFilePath = join(dataDir, 'p2p-fast-peers.json');
        this.stateFilePath = join(dataDir, 'p2p-fast-auto.json');
        this.discovery = new P2pAddressDiscovery(dataDir, this.network);
        // A configured peer setting accepts one endpoint; the plural key is a single-value alias;
        // an explicitly supplied singular value (including blank) takes precedence.
        const raw = config.get<string>('BITCOIN_P2P_FAST_PEER') ?? config.get<string>('BITCOIN_P2P_FAST_PEERS') ?? '';
        if (raw.trim()) {
            try {
                const peer = normalizeConfiguredPeer(raw, this.network);
                this.configured.set(peer, new PeerRuntime(peer, true));
            } catch (error) {
                console.warn(`Invalid configured P2P fast peer ignored (${raw}): ${error.message}`);
            }
        }
        this.isEnabled = this.managementEnabled || this.configured.size > 0;
    }

    onModuleInit(): Promise<void> {
        if (this.ready) throw new Error('P2P-fast peer manager can only be started once');
        this.subscriptions.push(this.transport.events$.subscribe(event => {
            const entry = this.find(event.peer);
            if (!entry) return;
            if (event.state) entry.setState(event.state, event.error);
            if (event.tcpConnected) {
                entry.snapshot.connectionCount++;
                entry.snapshot.lastConnectedMs = Date.now();
                const latency = event.tcpPingMs;
                if (Number.isFinite(latency)) {
                    entry.snapshot.discoveryPingMs = round(latency);
                    if (!entry.snapshot.pingSamples || entry.snapshot.tcpPingMs == null) entry.snapshot.tcpPingMs = round(latency);
                }
                if (!entry.initialProbeStarted && !entry.controller.signal.aborted) {
                    entry.initialProbeStarted = true;
                    entry.probeTask = this.runProbe(entry, entry.controller.signal).catch(() => undefined);
                }
            }
        }));
        this.subscriptions.push(this.transport.fastBlocks$.subscribe(peer => {
            const entry = this.find(peer);
            if (!entry) return;
            entry.snapshot.fastBlockCount++;
            entry.snapshot.lastFastBlockMs = Date.now();
            if (!entry.removalPending && this.managementEnabled) {
                this.dirty = true;
                this.requestMaintenance();
            }
        }));
        this.ready = this.initialize();
        return this.ready;
    }

    private async initialize(): Promise<void> {
        if (this.managementEnabled) {
            await fs.mkdir(dirname(this.stateFilePath), { recursive: true });
            const storedPeers = await this.readJson(this.peerFilePath, false, this.controller.signal);
            if (Array.isArray(storedPeers)) this.fixedPeers = this.normalizeStored(storedPeers);
            const stored = await this.readJson(this.stateFilePath, true, this.controller.signal) as StoredState | undefined;
            if (stored && typeof stored === 'object') this.restoreState(stored);
            this.restoreWinnersAndExpire();
            await this.saveState(undefined, undefined, this.controller.signal);
            await this.mirrorPeers();
        }
        this.reconcile();
        if (this.managementEnabled && !this.stopping) {
            this.maintenanceTimer = setInterval(() => this.requestMaintenance(), 5000);
            this.maintenanceTimer.unref();
            if (this.isMainnet) {
                this.discoveryTimer = setInterval(() => this.requestDiscovery(), 300_000);
                this.discoveryTimer.unref();
                this.requestDiscovery();
            }
        }
        this.initialized = true;
        this.logger.info('peer_manager_ready', { enabled: this.isEnabled, management_enabled: this.managementEnabled,
            configured_peers: this.configured.size, fixed_peers: this.managed.size, automatic_peers: this.automatic.size,
            auto_discovery: this.managementEnabled && this.isMainnet && this.settings.enabled,
            peer_file: this.peerFilePath });
    }

    private async readJson(path: string, relaxedState = false, signal?: AbortSignal): Promise<unknown> {
        try {
            const json = await fs.readFile(path, { encoding: 'utf8', signal });
            return relaxedState ? normalizeStateJsonProperties(parseStateJson(json), STORED_PROPERTY_NAMES) : JSON.parse(json.replace(/^\ufeff/, ''));
        }
        catch (error) {
            throwIfAborted(signal);
            if (error.code !== 'ENOENT') console.warn(`P2P state could not be loaded (${path}): ${error.message}`);
            return undefined;
        }
    }

    private restoreState(stored: StoredState): void {
        if (Array.isArray(stored.fixedPeers)) this.fixedPeers = this.normalizeStored(stored.fixedPeers);
        if (stored.settings) {
            try { this.settings = validateSettings({ enabled: false, ...stored.settings }); }
            catch (error) { console.warn(`Invalid stored P2P settings ignored: ${error.message}`); }
        }
        for (const peer of [...(Array.isArray(stored.blacklistedPeers) ? stored.blacklistedPeers : []),
            ...(Array.isArray(stored.cooldowns) ? stored.cooldowns.map(item => item?.peer) : [])]) {
            try { this.blacklist.add(normalizeConfiguredPeer(peer, this.network)); } catch { /* Ignore isolated malformed records. */ }
        }
        const now = Date.now();
        for (const rawRecord of Array.isArray(stored.peerHistory) ? stored.peerHistory : []) {
            const record = rawRecord && { fastBlockCount: 0, lastFastBlockMs: 0, autoSelectedMs: 0, ...rawRecord };
            const normalized = this.validateHistory(record, now);
            if (normalized && validTimestamp(record.autoSelectedMs) && record.autoSelectedMs <= now) {
                this.autoHistory.set(normalized, { peer: normalized, fastBlockCount: record.fastBlockCount,
                    lastFastBlockMs: record.lastFastBlockMs, autoSelectedMs: record.autoSelectedMs });
            }
        }
        for (const rawRecord of Array.isArray(stored.fixedPeerHistory) ? stored.fixedPeerHistory : []) {
            const record = rawRecord && { fastBlockCount: 0, lastFastBlockMs: 0, fixedSinceMs: 0, ...rawRecord };
            const normalized = this.validateHistory(record, now);
            if (normalized && (!Array.isArray(stored.fixedPeers) || this.fixedPeers.includes(normalized)) &&
                validTimestamp(record.fixedSinceMs) && record.fixedSinceMs > 0 && record.fixedSinceMs <= now) {
                this.fixedHistory.set(normalized, { peer: normalized, fastBlockCount: record.fastBlockCount,
                    lastFastBlockMs: record.lastFastBlockMs, fixedSinceMs: record.fixedSinceMs });
            }
        }
        if (!Array.isArray(stored.fixedPeers)) this.fixedPeers = this.normalizeStored([...this.fixedPeers, ...this.fixedHistory.keys()]);
    }

    private validateHistory(record: FastHistory, now: number): string | undefined {
        if (!record || !Number.isSafeInteger(record.fastBlockCount) || record.fastBlockCount < 0 || record.fastBlockCount > 1_000_000_000_000 ||
            !validTimestamp(record.lastFastBlockMs) || record.lastFastBlockMs > now) return;
        try {
            const peer = normalizeConfiguredPeer(record.peer, this.network);
            if (!this.blacklist.has(peer)) return peer;
        } catch { /* Ignore isolated malformed records. */ }
    }

    private restoreWinnersAndExpire(): void {
        const now = Date.now();
        this.fixedPeers = this.fixedPeers.filter(peer => {
            if (this.blacklist.has(peer)) return false;
            const history = this.fixedHistory.get(peer) || { peer, fastBlockCount: 0, lastFastBlockMs: 0, fixedSinceMs: now };
            this.fixedHistory.set(peer, history);
            if (!hasPeerBecomeInactive(history.lastFastBlockMs, history.fixedSinceMs, now, this.settings.fixedInactiveHours)) return true;
            this.blacklistPeer(peer);
            return false;
        });
        for (const history of [...this.autoHistory.values()].sort((a, b) => b.lastFastBlockMs - a.lastFastBlockMs)) {
            if (!history.fastBlockCount || this.configured.has(history.peer) || this.fixedPeers.includes(history.peer) || this.blacklist.has(history.peer)) continue;
            if (hasPeerBecomeInactive(history.lastFastBlockMs, history.autoSelectedMs, now, this.settings.fixedInactiveHours)) {
                this.blacklistPeer(history.peer);
                continue;
            }
            if (this.fixedPeers.length >= MAX_PEERS) continue;
            this.fixedPeers.push(history.peer);
            this.fixedHistory.set(history.peer, { peer: history.peer, fastBlockCount: history.fastBlockCount, lastFastBlockMs: history.lastFastBlockMs, fixedSinceMs: now });
            this.autoHistory.delete(history.peer);
        }
    }

    private normalizeStored(peers: unknown[]): string[] {
        const result = new Set<string>();
        for (const peer of peers) {
            if (result.size >= MAX_PEERS) break;
            try {
                const normalized = normalizeConfiguredPeer(peer as string, this.network);
                if (!this.configured.has(normalized)) result.add(normalized);
            } catch { /* A malformed stored endpoint must not disable other peers. */ }
        }
        return [...result];
    }

    private start(entry: PeerRuntime): void {
        if (this.stopping || entry.connectionTask) return;
        if (entry.controller.signal.aborted) entry.controller = new AbortController();
        const controller = entry.controller;
        const abort = () => controller.abort();
        this.controller.signal.addEventListener('abort', abort, { once: true });
        entry.detachService = () => this.controller.signal.removeEventListener('abort', abort);
        entry.connectionTask = this.transport.runPeer(entry.peer, entry.controller.signal).catch(error => {
            if (!entry.controller.signal.aborted) entry.setState('failed', error.message);
        });
    }

    private reconcile(): void {
        for (const entry of this.configured.values()) this.start(entry);
        for (const peer of this.fixedPeers) {
            if (this.managed.has(peer)) continue;
            const entry = new PeerRuntime(peer);
            const history = this.fixedHistory.get(peer) || { peer, fastBlockCount: 0, lastFastBlockMs: 0, fixedSinceMs: Date.now() };
            this.fixedHistory.set(peer, history);
            Object.assign(entry.snapshot, history);
            this.managed.set(peer, entry);
            this.start(entry);
        }
    }

    private get isMainnet(): boolean { return this.network === 'mainnet' || this.network === 'bitcoin'; }
    private find(peer: string): PeerRuntime | undefined { return this.managed.get(peer) || this.automatic.get(peer) || this.configured.get(peer); }

    private async waitReady(signal?: AbortSignal): Promise<void> {
        if (!this.ready) throw new Error('P2P-fast peer manager is not running');
        await waitWithAbort(this.ready, signal);
        this.ensureRunning();
        throwIfAborted(signal);
    }

    private ensureRunning(): void { if (this.stopping) throw new Error('P2P-fast peer manager is stopping'); }
    private ensureManagement(): void { if (!this.managementEnabled) throw new Error('P2P-fast peer management is disabled'); }

    private serialize<T>(action: () => Promise<T>, shutdown = false, signal?: AbortSignal): Promise<T> {
        let entered = false;
        const result = this.mutationTail.then(async () => {
            entered = true;
            throwIfAborted(signal);
            if (!shutdown) this.ensureRunning();
            return action();
        });
        this.mutationTail = result.catch(() => undefined);
        return waitWithAbort(result, signal, () => !entered);
    }

    async getPeers(signal?: AbortSignal): Promise<P2pFastPeerSnapshot[]> {
        await this.waitReady(signal);
        return this.serialize(async () => {
            const result = [...this.managed.values(), ...this.automatic.values(), ...this.configured.values()].map(entry => ({ ...entry.snapshot, fastRank: 0 }));
            result.filter(peer => peer.fastBlockCount > 0).sort((a, b) => b.fastBlockCount - a.fastBlockCount || b.lastFastBlockMs - a.lastFastBlockMs)
                .forEach((peer, index) => { peer.fastRank = index + 1; });
            return result.sort((a, b) => comparePeerNames(a.peer, b.peer));
        }, false, signal);
    }

    private status(): P2pFastAutoStatus {
        return { settings: { ...this.settings }, available: this.isMainnet, activePeers: this.automatic.size,
            blacklistedPeers: this.blacklist.size, blacklistedPeerSample: [...this.blacklist].slice(0, 20),
            candidatePeers: this.candidateCount, lastDiscoveryMs: this.lastDiscoveryMs, lastError: this.discoveryError };
    }

    async getAutoStatus(signal?: AbortSignal): Promise<P2pFastAutoStatus> {
        this.ensureManagement();
        await this.waitReady(signal);
        return this.serialize(async () => this.status(), false, signal);
    }

    async updateAutoSettings(input: P2pFastAutoSettings, signal?: AbortSignal): Promise<P2pFastAutoStatus> {
        this.ensureManagement();
        const settings = validateSettings(input);
        if (settings.enabled && !this.isMainnet) throw new Error('Automatic peer discovery is available only on mainnet');
        await this.waitReady(signal);
        return this.serialize(async () => {
            await this.saveState(this.fixedPeers, settings, signal);
            this.settings = settings;
            this.requestMaintenance();
            this.requestDiscovery();
            if (!settings.enabled) await this.disableAutoPeers();
            return this.status();
        }, false, signal);
    }

    async clearBlacklist(signal?: AbortSignal): Promise<P2pFastAutoStatus> {
        this.ensureManagement();
        await this.waitReady(signal);
        return this.serialize(async () => {
            if (!this.blacklist.size) return this.status();
            const before = [...this.blacklist];
            this.blacklist.clear();
            try { await this.saveState(undefined, undefined, signal); }
            catch (error) { for (const peer of before) this.blacklist.add(peer); throw error; }
            this.requestDiscovery();
            return this.status();
        }, false, signal);
    }

    async exportManagedPeers(signal?: AbortSignal): Promise<string[]> {
        this.ensureManagement();
        await this.waitReady(signal);
        return this.serialize(async () => [...this.fixedPeers], false, signal);
    }

    private normalizeManaged(peer: string): string {
        try { return normalizeManagedPeer(peer, this.network); }
        catch (error) { throw new RangeError(error.message); }
    }

    async addPeer(peer: string, signal?: AbortSignal): Promise<void> {
        this.ensureManagement();
        const normalized = this.normalizeManaged(peer);
        if (this.configured.has(normalized)) throw new Error('Peer is already configured as a Bitcoin P2P fast peer');
        await this.waitReady(signal);
        return this.serialize(() => this.addFixedPeer(normalized, signal), false, signal);
    }

    private async addFixedPeer(peer: string, signal?: AbortSignal): Promise<void> {
        if (this.fixedPeers.includes(peer)) throw new Error('Peer is already configured');
        if (this.fixedPeers.length >= MAX_PEERS) throw new Error(`A maximum of ${MAX_PEERS} peers is allowed`);
        const updated = [...this.fixedPeers, peer];
        const entry = this.automatic.get(peer);
        const history = entry?.snapshot || this.autoHistory.get(peer);
        const oldFixed = this.fixedHistory.get(peer);
        const oldAuto = this.autoHistory.get(peer);
        const wasBlacklisted = this.blacklist.delete(peer);
        const fixedSinceMs = Date.now();
        this.fixedHistory.set(peer, { peer, fastBlockCount: history?.fastBlockCount || 0, lastFastBlockMs: history?.lastFastBlockMs || 0, fixedSinceMs });
        this.autoHistory.delete(peer);
        try { await this.saveState(updated, undefined, signal); }
        catch (error) {
            if (wasBlacklisted) this.blacklist.add(peer);
            if (oldAuto) this.autoHistory.set(peer, oldAuto);
            if (oldFixed) this.fixedHistory.set(peer, oldFixed); else this.fixedHistory.delete(peer);
            throw error;
        }
        this.fixedPeers = updated;
        if (entry) {
            entry.snapshot.isManaged = true;
            entry.snapshot.isAuto = false;
            entry.snapshot.fixedSinceMs = fixedSinceMs;
            this.managed.set(peer, entry);
            this.automatic.delete(peer);
            this.start(entry);
            this.requestDiscovery();
        } else this.reconcile();
        await this.mirrorPeers();
    }

    async removePeer(peer: string, signal?: AbortSignal): Promise<boolean> {
        this.ensureManagement();
        const normalized = this.normalizeManaged(peer);
        await this.waitReady(signal);
        return this.serialize(async () => {
            const entry = this.managed.get(normalized) || this.automatic.get(normalized);
            if (!entry) return false;
            entry.removalPending = true;
            await this.removeReserved([entry], signal);
            this.requestMaintenance();
            this.requestDiscovery();
            return true;
        }, false, signal);
    }

    async importPeers(peers: string[], signal?: AbortSignal): Promise<void> {
        this.ensureManagement();
        if (!Array.isArray(peers) || peers.length > MAX_PEERS) throw new RangeError(`Import requires an array of at most ${MAX_PEERS} peers`);
        const normalized = peers.map(peer => this.normalizeManaged(peer));
        if (new Set(normalized).size !== normalized.length) throw new RangeError('Duplicate peer in import');
        await this.waitReady(signal);
        return this.serialize(async () => {
            const updated = [...this.managed.values()].filter(entry => entry.snapshot.state === 'connected' && !this.blacklist.has(entry.peer)).map(entry => entry.peer);
            for (const peer of normalized) {
                if (updated.length >= MAX_PEERS) break;
                if (!this.configured.has(peer) && !this.automatic.has(peer) && !this.blacklist.has(peer) && !updated.includes(peer)) updated.push(peer);
            }
            const removed = [...this.managed.values()].filter(entry => !updated.includes(entry.peer));
            const addedBlacklist: string[] = [];
            for (const entry of removed) {
                entry.removalPending = true;
                if (!this.blacklist.has(entry.peer)) { this.blacklist.add(entry.peer); addedBlacklist.push(entry.peer); }
            }
            try { await this.saveState(updated, undefined, signal); }
            catch (error) {
                for (const peer of addedBlacklist) this.blacklist.delete(peer);
                for (const entry of removed) entry.removalPending = false;
                this.dirty = true;
                throw error;
            }
            this.fixedPeers = updated;
            for (const entry of removed) { await entry.stop(); this.managed.delete(entry.peer); }
            this.reconcile();
            await this.mirrorPeers();
            this.requestMaintenance();
        }, false, signal);
    }

    async probePeer(peer: string, signal: AbortSignal = this.controller.signal): Promise<number> {
        const normalized = this.normalizeManaged(peer);
        await this.waitReady(signal);
        const entry = this.find(normalized);
        if (!entry) throw new Error('Peer is not active or configured');
        return this.runProbe(entry, signal);
    }

    private async runProbe(entry: PeerRuntime, signal: AbortSignal): Promise<number> {
        const samples: number[] = [];
        let lastError: Error;
        for (let index = 0; index < 5; index++) {
            if (signal.aborted) throw new Error('P2P probe cancelled');
            try { samples.push(await this.transport.probePeer(entry.peer, signal)); }
            catch (error) { if (signal.aborted) throw error; lastError = error; }
        }
        if (!samples.length) {
            entry.snapshot.tcpPingMs = null;
            entry.snapshot.pingSamples = 0;
            entry.snapshot.probeError = lastError?.message || 'TCP connect failed';
            throw lastError || new Error('TCP connect failed');
        }
        const minimum = Math.min(...samples);
        entry.snapshot.tcpPingMs = round(minimum);
        entry.snapshot.pingSamples = samples.length;
        entry.snapshot.probeError = null;
        return minimum;
    }

    private async removeReserved(entries: PeerRuntime[], signal?: AbortSignal): Promise<void> {
        const removed = new Set(entries.map(entry => entry.peer));
        const updated = this.fixedPeers.filter(peer => !removed.has(peer));
        const addedBlacklist = entries.filter(entry => !this.blacklist.has(entry.peer)).map(entry => entry.peer);
        for (const peer of addedBlacklist) this.blacklist.add(peer);
        try { await this.saveState(updated, undefined, signal); }
        catch (error) {
            for (const peer of addedBlacklist) this.blacklist.delete(peer);
            for (const entry of entries) entry.removalPending = false;
            this.dirty = true;
            throw error;
        }
        this.fixedPeers = updated;
        for (const entry of entries) {
            await entry.stop();
            this.managed.delete(entry.peer);
            this.automatic.delete(entry.peer);
            if (this.logger.isEnabled('debug')) this.logger.debug('peer_removed', { peer: entry.peer, blacklisted: true,
                fast_blocks: entry.snapshot.fastBlockCount, last_error: entry.snapshot.lastError });
        }
        await this.mirrorPeers();
    }

    private async promoteWinners(signal?: AbortSignal): Promise<void> {
        for (const entry of [...this.automatic.values()]) {
            if (this.fixedPeers.length >= MAX_PEERS) break;
            if (entry.snapshot.fastBlockCount > 0 && !entry.removalPending) {
                await this.addFixedPeer(entry.peer, signal);
                this.logger.info('fast_peer_promoted', { peer: entry.peer, fast_blocks: entry.snapshot.fastBlockCount });
            }
        }
        for (const history of [...this.autoHistory.values()]) {
            if (this.fixedPeers.length >= MAX_PEERS) break;
            if (history.fastBlockCount > 0 && !this.find(history.peer) && !this.blacklist.has(history.peer)) await this.addFixedPeer(history.peer, signal);
        }
    }

    private requestMaintenance(): void {
        if (this.stopping || !this.managementEnabled || this.requestedMaintenance) return;
        this.requestedMaintenance = setTimeout(() => {
            this.requestedMaintenance = undefined;
            void this.waitReady(this.controller.signal).then(() => this.serialize(() => this.maintainPeers(), false, this.controller.signal)).catch(error => {
                if (!this.stopping) { this.dirty = true; console.warn(`P2P peer maintenance failed: ${error.message}`); }
            });
        }, 0);
        this.requestedMaintenance.unref();
    }

    private async maintainPeers(): Promise<void> {
        const wasDirty = this.dirty;
        this.dirty = false;
        await this.promoteWinners(this.controller.signal);
        const now = Date.now();
        const removed = [...this.managed.values()].filter(entry => entry.reserveTimeout(now, this.settings.fixedInactiveHours))
            .concat([...this.automatic.values()].filter(entry => entry.reserveTimeout(now, this.settings.inactiveHours)));
        if (removed.length) {
            await this.removeReserved(removed, this.controller.signal);
            await this.promoteWinners(this.controller.signal);
            this.requestDiscovery();
        } else if (wasDirty) await this.saveState(undefined, undefined, this.controller.signal);
        await this.mirrorPeers();
    }

    private requestDiscovery(): void {
        if (this.stopping || !this.managementEnabled || !this.isMainnet) return;
        this.discoveryRequested = true;
        if (this.refreshTask) return;
        this.refreshTask = Promise.resolve().then(async () => {
            await this.waitReady();
            while (this.discoveryRequested && !this.stopping) {
                this.discoveryRequested = false;
                try {
                    if (this.settings.enabled) await this.refreshAutoPeers();
                    else if (this.automatic.size) await this.serialize(async () => {
                        // A later settings request can re-enable discovery while this waits.
                        if (!this.settings.enabled) await this.disableAutoPeers();
                    }, false, this.controller.signal);
                }
                catch (error) {
                    if (!this.stopping) { this.discoveryError = error.message;
                        this.logger.warn('discovery_failed', { error: error.message }); }
                }
            }
        }).catch(error => { if (!this.stopping) this.discoveryError = error.message; }).finally(() => {
            this.refreshTask = undefined;
            // Keep a signal delivered after the loop exited but before its task completed.
            if (this.discoveryRequested && !this.stopping) this.requestDiscovery();
        });
    }

    private async refreshAutoPeers(): Promise<void> {
        const started = Date.now();
        // Address discovery never holds the mutation queue while making network requests.
        let candidates = await this.discovery.discover([...this.fixedPeers, ...this.automatic.keys(), ...this.configured.keys()],
            this.settings.enableIpv6, peer => this.blacklist.has(peer), this.controller.signal);
        this.lastDiscoveryMs = Date.now();
        this.discoveryError = null;
        await this.serialize(async () => {
            if (!this.settings.enabled) return;
            if (!this.settings.enableIpv6) candidates = candidates.filter(candidate => !isIpv6PeerEndpoint(candidate.peer));
            this.candidateCount = candidates.length;
            await this.promoteWinners(this.controller.signal);
            const now = Date.now();
            const candidateMap = new Map(candidates.map(candidate => [candidate.peer, candidate]));
            for (const entry of [...this.automatic.values()]) {
                const candidate = candidateMap.get(entry.peer);
                if (candidate?.pingMs != null) entry.snapshot.discoveryPingMs = candidate.pingMs;
                this.rememberAuto(entry);
                if (!this.settings.enableIpv6 && isIpv6PeerEndpoint(entry.peer) && !entry.snapshot.fastBlockCount) {
                    entry.removalPending = true;
                    await entry.stop();
                    this.rememberAuto(entry);
                    this.automatic.delete(entry.peer);
                    continue;
                }
                if (entry.reserveTimeout(now, this.settings.inactiveHours)) await this.removeReserved([entry], this.controller.signal);
            }
            const keep = new Set([...this.automatic.values()].sort((a, b) => b.snapshot.fastBlockCount - a.snapshot.fastBlockCount ||
                b.snapshot.lastFastBlockMs - a.snapshot.lastFastBlockMs || (a.snapshot.discoveryPingMs ?? Infinity) - (b.snapshot.discoveryPingMs ?? Infinity) ||
                a.snapshot.autoSelectedMs - b.snapshot.autoSelectedMs).slice(0, this.settings.targetPeers).map(entry => entry.peer));
            for (const entry of [...this.automatic.values()]) {
                if (!keep.has(entry.peer) && !entry.snapshot.fastBlockCount && !entry.removalPending) {
                    entry.removalPending = true;
                    await this.removeReserved([entry], this.controller.signal);
                }
            }
            candidates.sort((a, b) => this.compareCandidates(a, b));
            for (const candidate of candidates) {
                if (this.automatic.size >= this.settings.targetPeers) break;
                if (this.find(candidate.peer) || this.blacklist.has(candidate.peer)) continue;
                const history = this.autoHistory.get(candidate.peer);
                if (history && hasPeerBecomeInactive(history.lastFastBlockMs, history.autoSelectedMs, now, this.settings.inactiveHours)) {
                    this.blacklistPeer(candidate.peer);
                    continue;
                }
                const entry = new PeerRuntime(candidate.peer, false, true);
                if (history) Object.assign(entry.snapshot, history);
                entry.snapshot.autoSelectedMs = history?.autoSelectedMs > 0 ? history.autoSelectedMs : now;
                entry.snapshot.discoveryPingMs = candidate.pingMs;
                this.automatic.set(entry.peer, entry);
                this.rememberAuto(entry);
                this.start(entry);
                if (history?.fastBlockCount) this.requestMaintenance();
            }
            this.pruneHistory(now);
            await this.saveState(undefined, undefined, this.controller.signal);
        }, false, this.controller.signal);
        if (this.logger.isEnabled('debug')) this.logger.debug('discovery_complete', { candidates: this.candidateCount, automatic_peers: this.automatic.size,
            target_peers: this.settings.targetPeers, duration_ms: Date.now() - started });
    }

    private compareCandidates(a: AutoPeerCandidate, b: AutoPeerCandidate): number {
        const ah = this.autoHistory.get(a.peer);
        const bh = this.autoHistory.get(b.peer);
        return Number(Boolean(bh?.fastBlockCount)) - Number(Boolean(ah?.fastBlockCount)) ||
            (bh?.fastBlockCount || 0) - (ah?.fastBlockCount || 0) || (bh?.lastFastBlockMs || 0) - (ah?.lastFastBlockMs || 0) ||
            (a.pingMs != null ? 0 : a.sourcePriority + 1) - (b.pingMs != null ? 0 : b.sourcePriority + 1) ||
            (a.pingMs ?? Infinity) - (b.pingMs ?? Infinity) || b.addressTimeMs - a.addressTimeMs || comparePeerNames(a.peer, b.peer);
    }

    private rememberAuto(entry: PeerRuntime): void {
        const item = entry.snapshot;
        this.autoHistory.set(entry.peer, { peer: entry.peer, fastBlockCount: item.fastBlockCount, lastFastBlockMs: item.lastFastBlockMs, autoSelectedMs: item.autoSelectedMs });
    }

    private pruneHistory(now: number): void {
        for (const [peer, history] of this.autoHistory) {
            if (!this.automatic.has(peer) && Math.max(history.lastFastBlockMs, history.autoSelectedMs) < now - 30 * 86_400_000) this.autoHistory.delete(peer);
        }
        const removable = [...this.autoHistory.values()].filter(history => !this.automatic.has(history.peer))
            .sort((a, b) => Math.max(a.lastFastBlockMs, a.autoSelectedMs) - Math.max(b.lastFastBlockMs, b.autoSelectedMs));
        for (const history of removable) {
            if (this.autoHistory.size <= 4096) break;
            this.autoHistory.delete(history.peer);
        }
    }

    private async disableAutoPeers(): Promise<void> {
        await this.promoteWinners();
        for (const entry of this.automatic.values()) await entry.stop();
        await this.saveState();
        await this.promoteWinners();
        this.automatic.clear();
    }

    private blacklistPeer(peer: string): void {
        this.blacklist.add(peer);
        this.autoHistory.delete(peer);
        this.fixedHistory.delete(peer);
    }

    private async atomicWrite(path: string, value: unknown, signal?: AbortSignal): Promise<void> {
        const temp = `${path}.tmp`;
        let failure: unknown;
        try {
            await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', signal });
            throwIfAborted(signal);
            await fs.rename(temp, path);
        } catch (error) {
            failure = error;
        }
            // Preserve directories and unrelated contents when a failed write is injected.
            try { await fs.unlink(temp); } catch (error) { if (!['ENOENT', 'EISDIR', 'EPERM'].includes(error.code)) failure ??= error; }
        if (failure) throw failure;
    }

    private async saveState(fixedPeers = this.fixedPeers, settings = this.settings, signal?: AbortSignal): Promise<void> {
        const peers = fixedPeers.filter(peer => !this.blacklist.has(peer));
        const fixedSet = new Set(peers);
        const fixed = new Map([...this.fixedHistory].filter(([peer]) => fixedSet.has(peer)));
        const automatic = new Map([...this.autoHistory].filter(([peer]) => !fixedSet.has(peer) && !this.blacklist.has(peer)));
        for (const peer of peers) {
            if (!fixed.has(peer)) fixed.set(peer, { peer, fastBlockCount: 0, lastFastBlockMs: 0, fixedSinceMs: Date.now() });
        }
        for (const entry of [...this.managed.values(), ...this.automatic.values()]) {
            if (this.blacklist.has(entry.peer)) continue;
            const item = entry.snapshot;
            if (fixedSet.has(entry.peer)) fixed.set(entry.peer, { peer: entry.peer, fastBlockCount: item.fastBlockCount,
                lastFastBlockMs: item.lastFastBlockMs, fixedSinceMs: item.isAuto ? fixed.get(entry.peer).fixedSinceMs : item.fixedSinceMs });
            else if (item.isAuto) automatic.set(entry.peer, { peer: entry.peer, fastBlockCount: item.fastBlockCount,
                lastFastBlockMs: item.lastFastBlockMs, autoSelectedMs: item.autoSelectedMs });
        }
        await this.atomicWrite(this.stateFilePath, { settings, blacklistedPeers: [...this.blacklist].sort(),
            peerHistory: [...automatic.values()], fixedPeers: peers, fixedPeerHistory: [...fixed.values()] } as StoredState, signal);
        this.fixedHistory = fixed;
        this.autoHistory = automatic;
    }

    private async mirrorPeers(): Promise<void> {
        const serialized = JSON.stringify(this.fixedPeers);
        if (serialized === this.mirroredPeers) return;
        try { await this.atomicWrite(this.peerFilePath, this.fixedPeers); this.mirroredPeers = serialized; }
        catch (error) { console.warn(`P2P peer export mirror could not be updated: ${error.message}`); }
    }

    async onModuleDestroy(): Promise<void> {
        this.stopping = true;
        this.controller.abort();
        clearInterval(this.maintenanceTimer);
        clearInterval(this.discoveryTimer);
        clearTimeout(this.requestedMaintenance);
        if (!this.ready) return;
        try { await this.ready; } catch { /* Still stop configured sockets after partial initialization. */ }
        await this.serialize(async () => {
            for (const entry of [...this.managed.values(), ...this.automatic.values(), ...this.configured.values()]) await entry.stop();
            if (this.managementEnabled && this.initialized) {
                try { await this.saveState(); await this.promoteWinners(); await this.mirrorPeers(); }
                catch (error) { console.warn(`Failed to save P2P peer history at shutdown: ${error.message}`); }
            }
            this.managed.clear();
            this.automatic.clear();
        }, true);
        await this.refreshTask;
        for (const subscription of this.subscriptions) subscription.unsubscribe();
    }
}
