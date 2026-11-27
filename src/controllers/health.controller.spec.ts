import { HealthController } from './health.controller';

describe('mining readiness', () => {
    it('keeps liveness separate and rejects each unavailable mining dependency', async () => {
        let rpcReady = true, storageReady = true, databaseReady = true;
        const jobs = { isReady: true }, stratum = { isListening: true };
        const health = new HealthController({ readiness: async () => ({ ready: rpcReady }) } as any,
            { readiness: async () => ({ ready: storageReady }) } as any, jobs as any, stratum as any,
            { query: async () => { if (!databaseReady) throw new Error('offline'); return []; } } as any);
        expect(await health.ready()).toEqual({ ready: true });
        for (const dependency of ['rpc', 'storage', 'database', 'jobs', 'stratum']) {
            rpcReady = dependency !== 'rpc'; storageReady = dependency !== 'storage'; databaseReady = dependency !== 'database';
            jobs.isReady = dependency !== 'jobs'; stratum.isListening = dependency !== 'stratum';
            await expect(health.ready()).rejects.toMatchObject({ status: 503 });
            expect(health.live()).toEqual({ live: true });
        }
    });
});
