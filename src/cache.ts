import { Global, Module } from '@nestjs/common';

export const CACHE_MANAGER = Symbol.for('solo-pool.cache');

/** Small bounded process-local cache; never holds socket or block-template state. */
export class Cache {
  private readonly values = new Map<string, { value: unknown; expiresAt: number }>();
  async get<T>(key: string): Promise<T | undefined> {
    const entry = this.values.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) { this.values.delete(key); return undefined; }
    return structuredClone(entry.value) as T;
  }
  async set(key: string, value: unknown, ttl = 60000): Promise<void> {
    if (!Number.isFinite(ttl) || ttl <= 0) throw new Error('Cache TTL must be positive and finite');
    if (!this.values.has(key) && this.values.size >= 256) this.values.delete(this.values.keys().next().value);
    this.values.set(key, { value: structuredClone(value), expiresAt: Date.now() + ttl });
  }
  async del(key: string): Promise<boolean> { return this.values.delete(key); }
  async clear(): Promise<void> { this.values.clear(); }
}

@Global()
@Module({ providers: [{ provide: CACHE_MANAGER, useFactory: () => new Cache() }], exports: [CACHE_MANAGER] })
// biome-ignore lint/complexity/noStaticOnlyClass: Nest module metadata requires a class declaration.
export class CacheModule {
  static register() { return CacheModule; }
}
