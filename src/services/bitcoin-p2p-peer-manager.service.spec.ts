import { ConfigService } from '@nestjs/config';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Subject } from 'rxjs';
import type { BitcoinP2pFastService } from './bitcoin-p2p-fast.service';
import { BitcoinP2pPeerManagerService, hasPeerBecomeInactive } from './bitcoin-p2p-peer-manager.service';
import { configurePoolLogging, flushPoolLogs } from '../utils/pool-logger';
import { capturePoolLogWrites } from '../../test/helpers/logging';

const UUID = 'b128542c-c4aa-44fc-97eb-265e36df7bdd';
const PEER = '127.0.0.1:18444';
const SECOND = '127.0.0.1:18445';
const settings = { enabled: false, targetPeers: 1, inactiveHours: 24, enableIpv6: false, fixedInactiveHours: 24 };

async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 3000;
    while (!await condition()) {
        if (Date.now() >= deadline) throw new Error('Timed out waiting for peer lifecycle');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

describe('Bitcoin P2P peer manager lifecycle', () => {
    let directory: string;
    let manager: BitcoinP2pPeerManagerService;
    let events: Subject<any>;
    let fastBlocks: Subject<string>;
    let transport: any;
    let discover: jest.Mock;

    beforeEach(async () => {
        configurePoolLogging('info');
        directory = await fs.mkdtemp(join(tmpdir(), 'solo-p2p-manager-'));
        events = new Subject();
        fastBlocks = new Subject();
        transport = {
            events$: events.asObservable(), fastBlocks$: fastBlocks.asObservable(),
            runPeer: jest.fn((peer, signal: AbortSignal) => new Promise<void>(resolve => {
                events.next({ peer, state: 'connecting' });
                if (signal.aborted) resolve(); else signal.addEventListener('abort', () => resolve(), { once: true });
            })),
            probePeer: jest.fn().mockResolvedValue(5.123),
        };
        discover = jest.fn().mockResolvedValue([]);
    });

    afterEach(async () => {
        if (manager) await manager.onModuleDestroy();
        await fs.rm(directory, { recursive: true, force: true });
        manager = undefined;
        await flushPoolLogs();
        configurePoolLogging('info');
        jest.restoreAllMocks();
    });

    function create(extra: Record<string, string> = {}): BitcoinP2pPeerManagerService {
        manager = new BitcoinP2pPeerManagerService(new ConfigService({
            P2P_FAST_PEER_UUID: UUID, P2P_FAST_DATA_DIR: directory, NETWORK: 'regtest', ...extra,
        }), transport as BitcoinP2pFastService);
        (manager as any).discovery = { discover };
        return manager;
    }

    async function stored(value: unknown): Promise<void> {
        await fs.writeFile(join(directory, 'p2p-fast-auto.json'), JSON.stringify(value));
    }

    async function state(): Promise<any> {
        return JSON.parse(await fs.readFile(join(directory, 'p2p-fast-auto.json'), 'utf8'));
    }

    it.each(['info', 'debug'])('logs removal/discovery only at debug while maintaining peer state (%s)', async level => {
        configurePoolLogging(level);
        const logs = jest.spyOn(console, 'log').mockImplementation();
        capturePoolLogWrites();
        create({ NETWORK: 'mainnet' });
        await manager.onModuleInit();
        await (manager as any).refreshTask;
        await manager.addPeer(PEER);
        expect(await manager.removePeer(PEER)).toBe(true);
        await (manager as any).refreshTask;
        expect((await manager.getPeers()).some(peer => peer.peer === PEER)).toBe(false);
        expect(discover).toHaveBeenCalled();
        await flushPoolLogs();
        for (const event of ['peer_removed', 'discovery_complete']) {
            const found = logs.mock.calls.map(([line]) => line as string).filter(line => line.includes(` ${event} `));
            if (level === 'info') expect(found).toHaveLength(0);
            else { expect(found.length).toBeGreaterThan(0); expect(found[0]).toContain(`DEBUG [p2p-manager] ${event}`); }
        }
    });

    it('keeps configured peers active when management is disabled and rejects malformed UUIDs', async () => {
        create({ P2P_FAST_PEER_UUID: '', BITCOIN_P2P_FAST_PEERS: PEER });
        await manager.onModuleInit();
        expect(await manager.getPeers()).toMatchObject([{ peer: PEER, isConfigured: true, isManaged: false }]);
        expect(transport.runPeer).toHaveBeenCalledTimes(1);
        await expect(manager.addPeer(SECOND)).rejects.toThrow('disabled');
        expect(() => new BitcoinP2pPeerManagerService(new ConfigService({ P2P_FAST_PEER_UUID: 'not-a-uuid' }), transport)).toThrow('UUID');
        await expect(fs.stat(join(directory, 'p2p-fast-auto.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('rejects a peer list where one endpoint is required', async () => {
        const warning = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        create({ P2P_FAST_PEER_UUID: '', BITCOIN_P2P_FAST_PEERS: `bad:70000,${PEER},[invalid]:8333` });
        await manager.onModuleInit();
        expect(await manager.getPeers()).toEqual([]);
        expect(manager.isEnabled).toBe(false);
        expect(transport.runPeer).not.toHaveBeenCalled();
        expect(warning).toHaveBeenCalledTimes(1);
    });

    it('prefers the singular configured peer and ignores unsupported peer-limit settings', async () => {
        create({ P2P_FAST_PEER_UUID: '', BITCOIN_P2P_FAST_PEER: SECOND, BITCOIN_P2P_FAST_PEERS: PEER,
            BITCOIN_P2P_FAST_MAX_PEERS: 'invalid-old-value' });
        await manager.onModuleInit();
        expect(await manager.getPeers()).toMatchObject([{ peer: SECOND, isConfigured: true }]);
        expect(transport.runPeer).toHaveBeenCalledTimes(1);
    });

    it('lets a blank singular configured peer disable the plural compatibility alias', async () => {
        create({ P2P_FAST_PEER_UUID: '', BITCOIN_P2P_FAST_PEER: '', BITCOIN_P2P_FAST_PEERS: PEER });
        await manager.onModuleInit();
        expect(await manager.getPeers()).toEqual([]);
        expect(manager.isEnabled).toBe(false);
        expect(transport.runPeer).not.toHaveBeenCalled();
    });

    it('does not overwrite uncommitted startup state when initialization fails', async () => {
        const original = { settings, fixedPeers: [PEER] };
        await stored(original);
        create();
        const save = jest.spyOn(manager as any, 'saveState').mockRejectedValueOnce(new Error('write failed'));
        await expect(manager.onModuleInit()).rejects.toThrow('write failed');
        await manager.onModuleDestroy();
        expect(save).toHaveBeenCalledTimes(1);
        expect(await state()).toEqual(original);
        expect(transport.runPeer).not.toHaveBeenCalled();
        expect(fastBlocks.observers).toHaveLength(0);
        manager = undefined;
    });

    it('treats clearing an empty blacklist as a read even when persistence is unavailable', async () => {
        create();
        await manager.onModuleInit();
        await fs.mkdir(join(directory, 'p2p-fast-auto.json.tmp'));
        try {
            expect((await manager.clearBlacklist()).blacklistedPeers).toBe(0);
        } finally { await fs.rmdir(join(directory, 'p2p-fast-auto.json.tmp')); }
    });

    it('promotes fast winners without reconnecting, records five probe samples once, refills, and persists fixed history', async () => {
        await stored({ settings: { ...settings, enabled: true }, fixedPeers: [] });
        discover.mockResolvedValue([{ peer: PEER, pingMs: 8, addressTimeMs: Date.now(), sourcePriority: 1 },
            { peer: SECOND, pingMs: 10, addressTimeMs: Date.now(), sourcePriority: 1 }]);
        create({ NETWORK: 'mainnet' });
        await manager.onModuleInit();
        await until(async () => (await manager.getPeers()).some(peer => peer.peer === PEER));
        events.next({ peer: PEER, tcpConnected: true, tcpPingMs: 8 });
        events.next({ peer: PEER, state: 'connected' });
        await until(async () => (await manager.getPeers())[0]?.pingSamples === 5);
        const before = (await manager.getPeers())[0];
        expect(transport.probePeer).toHaveBeenCalledTimes(5);
        events.next({ peer: PEER, state: 'failed', error: 'closed' });
        events.next({ peer: PEER, state: 'connecting' });
        events.next({ peer: PEER, tcpConnected: true, tcpPingMs: 4 });
        events.next({ peer: PEER, state: 'connected' });
        expect(transport.probePeer).toHaveBeenCalledTimes(5);
        fastBlocks.next(PEER);
        fastBlocks.next(PEER);
        await until(async () => (await manager.getPeers()).some(peer => peer.peer === PEER && peer.isManaged));
        await until(async () => (await manager.getPeers()).some(peer => peer.peer === SECOND && peer.isAuto));
        const pinned = (await manager.getPeers()).find(peer => peer.peer === PEER);
        expect(pinned).toMatchObject({ isAuto: false, fastBlockCount: 2, fastRank: 1, pingSamples: 5,
            connectionCount: 2, reconnectCount: 1, firstConnectedMs: before.firstConnectedMs });
        expect(pinned.fixedSinceMs).toBeGreaterThan(0);
        expect(transport.runPeer.mock.calls.filter(([peer]) => peer === PEER)).toHaveLength(1);
        expect(await manager.probePeer(PEER)).toBe(5.123);
        expect(transport.probePeer).toHaveBeenCalledTimes(10);
        await manager.updateAutoSettings({ ...settings });
        expect((await manager.getPeers()).map(peer => peer.peer)).toEqual([PEER]);
        expect(await manager.exportManagedPeers()).toEqual([PEER]);
        await until(async () => (await state()).fixedPeerHistory.some(peer => peer.peer === PEER && peer.fastBlockCount === 2));
    });

    it('loads PascalCase snapshots, pending winners and fixed history while expiring offline peers', async () => {
        const now = Date.now();
        const expired = '127.0.0.1:18446';
        await stored({
            Settings: { Enabled: false, TargetPeers: 30, InactiveHours: 24, EnableIpv6: false, FixedInactiveHours: 2 },
            BlacklistedPeers: ['127.0.0.1:1'], FixedPeers: [PEER, expired],
            FixedPeerHistory: [null, { Peer: 'bad:99999', FastBlockCount: 1, LastFastBlockMs: now, FixedSinceMs: now },
                { Peer: PEER, FastBlockCount: 9, LastFastBlockMs: now - 1000, FixedSinceMs: now - 10 * 3_600_000 },
                { Peer: expired, FastBlockCount: 2, LastFastBlockMs: now - 3 * 3_600_000, FixedSinceMs: now - 10 * 3_600_000 }],
            PeerHistory: [{ Peer: SECOND, FastBlockCount: 3, LastFastBlockMs: now - 1000, AutoSelectedMs: now - 10_000 }],
        });
        await fs.writeFile(join(directory, 'p2p-fast-peers.json'), JSON.stringify(['127.0.0.1:1', '127.0.0.1:2']));
        create();
        await manager.onModuleInit();
        expect(await manager.getPeers()).toMatchObject([
            { peer: PEER, isManaged: true, fastBlockCount: 9, fixedSinceMs: now - 10 * 3_600_000 },
            { peer: SECOND, isManaged: true, fastBlockCount: 3 },
        ]);
        expect((await manager.getAutoStatus()).blacklistedPeerSample).toEqual(expect.arrayContaining([expired, '127.0.0.1:1']));
        expect(JSON.parse(await fs.readFile(join(directory, 'p2p-fast-peers.json'), 'utf8'))).toEqual([PEER, SECOND]);
        expect(discover).not.toHaveBeenCalled();
    });

    it('loads state comments, trailing commas and case-insensitive record names atomically', async () => {
        const now = Date.now();
        await fs.writeFile(join(directory, 'p2p-fast-auto.json'), `{
            // State JSON accepts comments and trailing commas.
            "sETTINGS": { "TARGETPEERS": 1, "InactiveHours": 24, },
            "FIXEDPEERS": ["${PEER}", "${SECOND}",],
            "fixedpeerhistory": [{ "PEER": "${PEER}", "FASTBLOCKCOUNT": 7,
                "LASTFASTBLOCKMS": ${now}, "FIXEDSINCEMS": ${now}, },
                { "peer": "${SECOND}", "fixedSinceMs": ${now - 25 * 3_600_000}, },],
        }`);
        create();
        await manager.onModuleInit();
        expect(await manager.getPeers()).toMatchObject([{ peer: PEER, fastBlockCount: 7 }]);
        expect((await manager.getAutoStatus()).settings.enabled).toBe(false);
        expect((await manager.getAutoStatus()).blacklistedPeerSample).toContain(SECOND);
        expect((await state()).fixedPeerHistory).toEqual([{ peer: PEER, fastBlockCount: 7, lastFastBlockMs: now, fixedSinceMs: now }]);
    });

    it('restarts a final winner published while automatic peers stop when discovery is disabled', async () => {
        await stored({ settings: { ...settings, enabled: true }, fixedPeers: [] });
        discover.mockResolvedValue([{ peer: PEER, pingMs: 5, addressTimeMs: Date.now(), sourcePriority: 1 }]);
        transport.runPeer.mockImplementation((peer, signal: AbortSignal) => new Promise<void>(resolve => {
            signal.addEventListener('abort', () => { fastBlocks.next(peer); resolve(); }, { once: true });
        }));
        create({ NETWORK: 'mainnet' });
        await manager.onModuleInit();
        await until(async () => (await manager.getPeers()).some(peer => peer.peer === PEER));
        const oldSignal = transport.runPeer.mock.calls[0][1];
        await manager.updateAutoSettings(settings);
        expect(await manager.getPeers()).toMatchObject([{ peer: PEER, isManaged: true, isAuto: false, fastBlockCount: 1 }]);
        expect(transport.runPeer).toHaveBeenCalledTimes(2);
        expect(oldSignal.aborted).toBe(true);
        expect(transport.runPeer.mock.calls[1][1].aborted).toBe(false);
    });

    it('retries a partially failed discovery disable until stopped automatic peers are removed', async () => {
        await stored({ settings: { ...settings, enabled: true }, fixedPeers: [] });
        discover.mockResolvedValue([{ peer: PEER, pingMs: 5, addressTimeMs: Date.now(), sourcePriority: 1 }]);
        create({ NETWORK: 'mainnet' });
        await manager.onModuleInit();
        await until(async () => (await manager.getPeers()).some(peer => peer.peer === PEER && peer.isAuto));
        const originalSave = (manager as any).saveState.bind(manager);
        jest.spyOn(manager as any, 'saveState').mockImplementationOnce((...args) => originalSave(...args))
            .mockRejectedValueOnce(new Error('transient write failure'));
        await expect(manager.updateAutoSettings(settings)).rejects.toThrow('transient write failure');
        await until(async () => (await manager.getPeers()).length === 0);
        expect((await manager.getAutoStatus()).settings.enabled).toBe(false);
        expect(transport.runPeer.mock.calls[0][1].aborted).toBe(true);
        expect((await state()).settings.enabled).toBe(false);
    });

    it('retains a discovery refresh signal delivered while the previous scan finishes', async () => {
        create({ NETWORK: 'mainnet' });
        const refresh = jest.spyOn(manager as any, 'refreshAutoPeers').mockImplementationOnce(() => ({
            // biome-ignore lint/suspicious/noThenProperty: This test intentionally simulates a thenable that ignores cancellation.
            then: resolve => {
                resolve();
                // The awaiting loop resumes first; this signal arrives before its finally handler.
                queueMicrotask(() => (manager as any).requestDiscovery());
            },
        })).mockResolvedValue(undefined);
        await manager.onModuleInit();
        await until(() => refresh.mock.calls.length === 2);
        expect(discover).not.toHaveBeenCalled();
    });

    it('allows a manual TCP probe to finish after its node is removed', async () => {
        create();
        await manager.onModuleInit();
        await manager.addPeer(PEER);
        let finishProbe: (milliseconds: number) => void;
        let probeSignal: AbortSignal;
        transport.probePeer.mockImplementationOnce((_peer, signal: AbortSignal) => {
            probeSignal = signal;
            return new Promise<number>(resolve => finishProbe = resolve);
        });
        const probe = manager.probePeer(PEER);
        await until(() => !!finishProbe);
        await manager.removePeer(PEER);
        expect(probeSignal.aborted).toBe(false);
        finishProbe(4);
        expect(await probe).toBe(4);
        expect(transport.probePeer).toHaveBeenCalledTimes(5);
        expect(await manager.getPeers()).toEqual([]);
    });

    it('uses the minimum successful TCP probe sample and records a failure only if all five attempts fail', async () => {
        create();
        await manager.onModuleInit();
        await manager.addPeer(PEER);
        transport.probePeer.mockRejectedValueOnce(new Error('first failed')).mockResolvedValueOnce(8.5)
            .mockResolvedValueOnce(3.25).mockRejectedValueOnce(new Error('fourth failed')).mockResolvedValueOnce(6);
        expect(await manager.probePeer(PEER)).toBe(3.25);
        expect(await manager.getPeers()).toMatchObject([{ peer: PEER, tcpPingMs: 3.25, pingSamples: 3, probeError: null }]);
        transport.probePeer.mockRejectedValue(new Error('TCP connect timed out after 15 seconds'));
        await expect(manager.probePeer(PEER)).rejects.toThrow('TCP connect timed out after 15 seconds');
        expect(transport.probePeer).toHaveBeenCalledTimes(10);
        expect(await manager.getPeers()).toMatchObject([{ peer: PEER, tcpPingMs: null, pingSamples: 0,
            probeError: 'TCP connect timed out after 15 seconds' }]);
    });

    it('preserves the previous TCP probe result when a manual probe is cancelled', async () => {
        create();
        await manager.onModuleInit();
        await manager.addPeer(PEER);
        await manager.probePeer(PEER);
        const controller = new AbortController();
        transport.probePeer.mockImplementationOnce((_peer, signal: AbortSignal) => new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('P2P probe cancelled')), { once: true });
        }));
        const probe = manager.probePeer(PEER, controller.signal);
        await until(() => transport.probePeer.mock.calls.length === 6);
        controller.abort();
        await expect(probe).rejects.toThrow('cancelled');
        expect(transport.probePeer).toHaveBeenCalledTimes(6);
        expect(await manager.getPeers()).toMatchObject([{ peer: PEER, tcpPingMs: 5.12, pingSamples: 5, probeError: null }]);
    });

    it('allows 128 fixed peers and automatic slots while enforcing capacity limits', async () => {
        create();
        await manager.onModuleInit();
        const peers = Array.from({ length: 128 }, (_, index) => `127.0.0.${index + 1}:1`);
        await manager.importPeers(peers);
        expect(await manager.exportManagedPeers()).toEqual(peers);
        await expect(manager.addPeer('127.0.1.1:1')).rejects.toThrow('maximum of 128');
        await expect(manager.importPeers([...peers, '127.0.1.1:1'])).rejects.toThrow('at most 128');
        expect((await manager.updateAutoSettings({ ...settings, targetPeers: 128 })).settings.targetPeers).toBe(128);
        await expect(manager.updateAutoSettings({ ...settings, targetPeers: 129 })).rejects.toThrow('1..128');
    });

    it('rolls back peer edits, settings and timeout removal when atomic persistence fails', async () => {
        create();
        await manager.onModuleInit();
        await manager.updateAutoSettings(settings);
        await manager.addPeer(PEER);
        const original = await fs.readFile(join(directory, 'p2p-fast-auto.json'), 'utf8');
        await fs.mkdir(join(directory, 'p2p-fast-auto.json.tmp'));
        try {
            await expect(manager.removePeer(PEER)).rejects.toBeDefined();
            await expect(manager.addPeer(SECOND)).rejects.toBeDefined();
            await expect(manager.updateAutoSettings({ ...settings, fixedInactiveHours: 2 })).rejects.toBeDefined();
            const runtime = (manager as any).managed.get(PEER);
            runtime.retryStartedAt = -1;
            runtime.snapshot.fixedSinceMs = Date.now() - 25 * 3_600_000;
            await expect((manager as any).serialize(() => (manager as any).maintainPeers())).rejects.toBeDefined();
            expect(runtime.removalPending).toBe(false);
            expect(await manager.exportManagedPeers()).toEqual([PEER]);
            expect((await manager.getAutoStatus()).blacklistedPeers).toBe(0);
            expect((await manager.getAutoStatus()).settings.fixedInactiveHours).toBe(24);
            expect(await fs.readFile(join(directory, 'p2p-fast-auto.json'), 'utf8')).toBe(original);
            runtime.snapshot.fixedSinceMs = Date.now();
        } finally { await fs.rmdir(join(directory, 'p2p-fast-auto.json.tmp')); }
    });

    it('promotes a saved winner once a fixed slot becomes available with discovery disabled', async () => {
        const now = Date.now();
        const peers = Array.from({ length: 128 }, (_, index) => `127.0.0.${index + 1}:1`);
        const winner = '127.0.1.1:1';
        await stored({ settings, fixedPeers: peers, fixedPeerHistory: peers.map(peer => ({
            peer, fastBlockCount: 0, lastFastBlockMs: 0, fixedSinceMs: now,
        })), peerHistory: [{ peer: winner, fastBlockCount: 5, lastFastBlockMs: now, autoSelectedMs: now }] });
        create();
        await manager.onModuleInit();
        expect(await manager.getPeers()).toHaveLength(128);
        await manager.removePeer(peers[0]);
        await until(async () => (await manager.getPeers()).some(peer => peer.peer === winner));
        expect(await manager.getPeers()).toHaveLength(128);
        expect((await manager.getPeers()).find(peer => peer.peer === winner)).toMatchObject({ isManaged: true, fastBlockCount: 5 });
        expect(discover).not.toHaveBeenCalled();
    });

    it('rotates IPv6 automatic peers without blacklisting them when IPv6 is disabled', async () => {
        const ipv6 = '[2606:4700:4700::1111]:8333';
        await stored({ settings: { ...settings, enabled: true, enableIpv6: true, targetPeers: 2 }, fixedPeers: [] });
        discover.mockResolvedValue([ipv6, PEER, SECOND].map((peer, index) => ({ peer, pingMs: index + 1, addressTimeMs: Date.now(), sourcePriority: 1 })));
        create({ NETWORK: 'mainnet' });
        await manager.onModuleInit();
        await until(async () => (await manager.getPeers()).some(peer => peer.peer === ipv6));
        await manager.updateAutoSettings({ ...settings, enabled: true, targetPeers: 2 });
        await until(async () => (await manager.getPeers()).some(peer => peer.peer === SECOND));
        expect((await manager.getPeers()).map(peer => peer.peer)).toEqual([PEER, SECOND]);
        expect((await manager.getAutoStatus()).blacklistedPeers).toBe(0);
        expect((await state()).peerHistory.some(peer => peer.peer === ipv6)).toBe(true);
    });

    it('uses monotonic retry age across brief handshakes and exempts configured peers from pruning', async () => {
        create({ BITCOIN_P2P_FAST_PEERS: SECOND });
        await manager.onModuleInit();
        await manager.addPeer(PEER);
        const runtime = (manager as any).managed.get(PEER);
        runtime.retryStartedAt = 1;
        events.next({ peer: PEER, state: 'connected' });
        events.next({ peer: PEER, state: 'failed' });
        expect(runtime.retryStartedAt).toBe(1);
        runtime.snapshot.fixedSinceMs = Date.now() - 25 * 3_600_000;
        const configured = (manager as any).configured.get(SECOND);
        configured.snapshot.fixedSinceMs = 1;
        await (manager as any).serialize(() => (manager as any).maintainPeers());
        expect((await manager.getPeers()).map(peer => peer.peer)).toEqual([SECOND]);
        expect((await manager.getAutoStatus()).blacklistedPeerSample).toContain(PEER);
        expect((await state()).fixedPeerHistory).toEqual([]);
    });

    it('keeps the retry deadline across brief connections and resets it after a stable minute', async () => {
        let now = 1000;
        const originalNow = Object.getOwnPropertyDescriptor(performance, 'now');
        Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
        try {
            create();
            await manager.onModuleInit();
            await manager.addPeer(PEER);
            await manager.addPeer(SECOND);
            const brief = (manager as any).managed.get(PEER);
            const stable = (manager as any).managed.get(SECOND);
            now = 20_000;
            events.next({ peer: PEER, state: 'connected' });
            events.next({ peer: SECOND, state: 'connected' });
            now = 40_000;
            events.next({ peer: PEER, state: 'failed' });
            events.next({ peer: PEER, state: 'connecting' });
            expect(brief.retryStartedAt).toBe(1000);
            now = 80_000;
            events.next({ peer: SECOND, state: 'failed' });
            expect(stable.retryStartedAt).toBe(0);
            events.next({ peer: SECOND, state: 'connecting' });
            expect(stable.retryStartedAt).toBe(80_000);
            await (manager as any).serialize(() => (manager as any).maintainPeers());
            expect((await manager.getPeers()).map(peer => peer.peer)).toEqual([SECOND]);
            expect((await manager.getAutoStatus()).blacklistedPeerSample).toContain(PEER);
        } finally {
            if (originalNow) Object.defineProperty(performance, 'now', originalNow);
            else delete (performance as any).now;
        }
    });

    it('imports connected fixed peers first, rejects duplicates, and does not resurrect a deleted peer from a stale mirror', async () => {
        create();
        await manager.onModuleInit();
        await manager.addPeer(PEER);
        await manager.addPeer(SECOND);
        events.next({ peer: PEER, state: 'connected' });
        await expect(manager.importPeers([SECOND, SECOND])).rejects.toThrow('Duplicate');
        await manager.importPeers(['127.0.0.1:18446']);
        expect(await manager.exportManagedPeers()).toEqual([PEER, '127.0.0.1:18446']);
        expect((await manager.getAutoStatus()).blacklistedPeerSample).toContain(SECOND);
        await manager.onModuleDestroy();
        await fs.writeFile(join(directory, 'p2p-fast-peers.json'), JSON.stringify([SECOND]));
        create();
        await manager.onModuleInit();
        expect(await manager.exportManagedPeers()).toEqual([PEER, '127.0.0.1:18446']);
        await manager.clearBlacklist();
        expect((await manager.getAutoStatus()).blacklistedPeers).toBe(0);
    });

    it('commits shutdown winners, rejects queued edits, aborts sockets and unsubscribes events', async () => {
        await stored({ settings: { ...settings, enabled: true }, fixedPeers: [] });
        discover.mockResolvedValue([{ peer: PEER, pingMs: 5, addressTimeMs: Date.now(), sourcePriority: 1 }]);
        create({ NETWORK: 'mainnet' });
        await manager.onModuleInit();
        await until(async () => (await manager.getPeers()).some(peer => peer.peer === PEER));
        let release: () => void;
        const lock = (manager as any).serialize(() => new Promise<void>(resolve => release = resolve));
        await until(() => !!release);
        fastBlocks.next(PEER);
        const queued = manager.addPeer(SECOND);
        const closing = manager.onModuleDestroy();
        release();
        await lock;
        await expect(queued).rejects.toThrow('stopping');
        await closing;
        const saved = await state();
        expect(saved.fixedPeers).toEqual([PEER]);
        expect(saved.fixedPeerHistory[0]).toMatchObject({ peer: PEER, fastBlockCount: 1 });
        expect(transport.runPeer.mock.calls[0][1].aborted).toBe(true);
        expect(fastBlocks.observers).toHaveLength(0);
        expect(events.observers).toHaveLength(0);
        manager = undefined;
    });

    it('checks inactivity at the boundary and handles invalid and future timestamps', () => {
        const now = Date.now();
        expect(hasPeerBecomeInactive(0, now - 3_600_000, now, 1)).toBe(true);
        expect(hasPeerBecomeInactive(now - 1, now - 10 * 3_600_000, now, 1)).toBe(false);
        expect(hasPeerBecomeInactive(now + 1, 0, now, 1)).toBe(false);
        expect(hasPeerBecomeInactive(0, 0, now, 1)).toBe(true);
        expect(hasPeerBecomeInactive(0, NaN, now, 1)).toBe(true);
    });
});
