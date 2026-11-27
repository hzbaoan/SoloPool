import { AddressType, getAddressInfo, validate } from 'bitcoin-address-validation';

export const POOL_NAME = 'Solo Pool';
export const DEFAULT_API_PORT = 3334;
export const DEFAULT_STRATUM_PORT = 3333;
export const API_PREFIX = 'api';

export const API_ROUTES = {
  config: 'config',
  info: 'info',
  pool: 'pool',
  network: 'network',
  infoChart: 'info/chart',
  client: 'client',
} as const;

export const CLIENT_ROUTES = {
  info: ':address',
  chart: ':address/chart',
  group: ':address/:workerName',
  worker: ':address/:workerName/:sessionId',
} as const;

export function apiPath(route: string): string {
  return `/${API_PREFIX}/${route}`;
}

/** Encode every identifier as one path segment, including miner-chosen names. */
export function clientPath(address: string, ...segments: string[]): string {
  return apiPath(`${API_ROUTES.client}/${[address, ...segments].map(encodeURIComponent).join('/')}`);
}

/** SQLite's timezone-less DATETIME values are UTC, never browser-local wall time. */
export function utcTimestamp(value: Date | string | number | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  let normalized: Date | string | number = value;
  if (typeof value === 'string') {
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?$/.test(value)) {
      normalized = `${value.replace(' ', 'T')}Z`;
    } else if (!/^\d{4}-\d{2}-\d{2}(?:T.*(?:Z|[+-]\d{2}:\d{2}))?$/i.test(value)) {
      return null;
    }
  }
  const date = normalized instanceof Date ? normalized : new Date(normalized);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export type BitcoinNetwork = 'mainnet' | 'testnet' | 'regtest';

export function isBitcoinAddress(value: unknown, network?: BitcoinNetwork): boolean {
  if (typeof value !== 'string' || !value.length || value.length > 90 || value !== value.trim()) return false;
  if (network === 'regtest' && value.toLowerCase().startsWith('tb1')) return false;
  // Regtest shares Base58 version bytes with testnet, but has its own SegWit HRP.
  const addressNetwork = network === 'regtest' && !value.toLowerCase().startsWith('bcrt1') ? 'testnet' : network;
  return (
    // The validator's JS API accepts these network names; its .d.ts incorrectly
    // describes bitcoinjs Network objects instead of the runtime string values.
    validate(value, addressNetwork as unknown as Parameters<typeof validate>[1]) &&
    getAddressInfo(value).type !== AddressType.unknown);
}

export interface DashboardConfig {
  name: string;
  network: BitcoinNetwork;
  stratumPort: number;
  /** Explicit public mining endpoint; null keeps the dashboard connection hint hidden. */
  stratumPublicUrl: string | null;
}

export interface ChartPoint {
  label: string;
  data: number;
}

export interface FoundBlock {
  height: number;
  minerAddress: string;
  worker: string;
  sessionId: string;
  hash?: string;
  confirmations?: number;
  status?: 'accepted' | 'active' | 'orphaned' | 'mature';
  rewardSatoshis?: number;
}

export interface UserAgentSummary {
  userAgent: string | null;
  count: number;
  bestDifficulty: number;
  totalHashRate: number;
}

export interface HighScore {
  updatedAt: string;
  bestDifficulty: number;
  bestDifficultyUserAgent: string | null;
}

/** Dates become strings in HTTP JSON; server-side results can use Date. */
export interface SiteInfo<TDate = string> {
  blockData: FoundBlock[];
  userAgents: UserAgentSummary[];
  highScores: HighScore[];
  uptime: TDate;
}

export interface PoolInfo {
  totalHashRate: number;
  blockHeight: number;
  totalMiners: number;
  blocksFound: FoundBlock[];
}

export interface NetworkInfo {
  blocks: number;
  currentblockweight: number;
  currentblocktx: number;
  difficulty: number;
  networkhashps: number;
  pooledtx: number;
  chain: 'main' | 'test' | 'testnet4' | 'signet' | 'regtest';
  warnings: string | string[];
}

export interface WorkerSummary<TDate = string> {
  sessionId: string;
  name: string;
  bestDifficulty: string;
  hashRate: number;
  startTime: TDate;
  lastSeen?: TDate;
}

export interface ClientInfo<TDate = string> {
  bestDifficulty?: number;
  workersCount: number;
  workers: WorkerSummary<TDate>[];
}

export interface WorkerGroupInfo {
  name: string;
  bestDifficulty: number;
  chartData: ChartPoint[];
}

export interface WorkerInfo<TDate = string> extends WorkerGroupInfo {
  sessionId: string;
  startTime: TDate;
}
