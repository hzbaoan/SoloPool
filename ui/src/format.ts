import { utcTimestamp, type ChartPoint, type ClientInfo } from '@solo-pool/shared';

export function hashRate(value: number | null | undefined): string {
  if (value == null || value < 0) return '0';
  const power = Math.max(0, Math.min(6, Math.floor(Math.log10(value) / 3)));
  return (value / 1000 ** power).toFixed(1) + [' H/s', ' KH/s', ' MH/s', ' GH/s', ' TH/s', ' PH/s', ' EH/s'][power];
}
export function numberSuffix(value: number | null | undefined): string {
  if (value == null || value < 0) return '0';
  const power = Math.max(0, Math.min(6, Math.floor(Math.log10(value) / 3)));
  return (value / 1000 ** power).toFixed(2) + ['', 'k', 'M', 'G', 'T', 'P', 'E'][power];
}
export function twoHourAverage(points: ChartPoint[], windowSize = 12): ChartPoint[] {
  if (!Number.isInteger(windowSize) || windowSize < 1) throw new RangeError('Window size must be a positive integer');
  const result: ChartPoint[] = [];
  for (let end = windowSize; end < points.length; end += windowSize) {
    const window = points.slice(end - windowSize + 1, end + 1);
    const values = window.map(point => Number(point.data)).filter(Number.isFinite);
    const last = window[window.length - 1];
    if (!last || !values.length) continue;
    result.push({ label: last.label, data: values.reduce((sum, value) => sum + value, 0) / values.length });
  }
  return result;
}
export function estimatedBlockTime(hashRate: number, difficulty: number): string {
  if (!Number.isFinite(hashRate) || hashRate <= 0 || !Number.isFinite(difficulty) || difficulty <= 0) return '~∞/block';
  const seconds = difficulty * 4294967296 / hashRate;
  if (!Number.isFinite(seconds) || seconds > 8_000_000_000_000) return '~∞/block';
  const units = [
    ['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400],
    ['hour', 3600], ['minute', 60], ['second', 1],
  ] as const;
  for (const [unit, size] of units) {
    if (seconds >= size) {
      const value = seconds / size;
      const compact = value >= 1000 ? `${numberSuffix(value)} ${unit}s` : `${value.toFixed(1)} ${unit}${value >= 2 ? 's' : ''}`;
      return `~${compact}/block`;
    }
  }
  return '~0.1 seconds/block';
}
export function ago(value: string | Date | number | undefined | null): string {
  if (value == null) return '';
  const timestamp = utcTimestamp(value);
  if (!timestamp) return String(value);
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(timestamp)) / 1000));
  if (seconds < 29) return 'Just now';
  for (const [unit, size] of [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]] as const) {
    if (seconds >= size) return `${(seconds / size).toFixed(1)} ${unit}s`;
  }
  return 'Just now';
}
export function groups(workers: ClientInfo['workers']) {
  const result = new Map<string, { sessionCount: number; totalHashRate: number; bestDifficulty: number; workers: ClientInfo['workers'] }>();
  for (const worker of workers) {
    let group = result.get(worker.name);
    if (!group) { group = { sessionCount: 0, totalHashRate: 0, bestDifficulty: 0, workers: [] }; result.set(worker.name, group); }
    group.sessionCount++; group.totalHashRate += Math.floor(worker.hashRate);
    const difficulty = Number(worker.bestDifficulty);
    if (difficulty > group.bestDifficulty) group.bestDifficulty = difficulty;
    group.workers.push(worker);
  }
  return result;
}
export function appPath(address: string, ...segments: string[]) { return `/app/${[address, ...segments].map(encodeURIComponent).join('/')}`; }
export function readRoute(pathname: string) {
  if (pathname === '/') return { kind: 'home' as const, segments: [] as string[] };
  try {
    const parts = pathname.split('/');
    if (parts[1] !== 'app' || parts.length < 3 || parts.length > 5 || parts.slice(2).some(p => !p)) return { kind: 'invalid' as const, segments: [] as string[] };
    return { kind: (parts.length === 3 ? 'address' : parts.length === 4 ? 'group' : 'session') as 'address' | 'group' | 'session', segments: parts.slice(2).map(decodeURIComponent) };
  } catch { return { kind: 'invalid' as const, segments: [] as string[] }; }
}
