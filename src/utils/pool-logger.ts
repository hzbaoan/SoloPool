import { write as writeFd } from 'node:fs';

export type PoolLogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, string | number | boolean | bigint | null | undefined>;
type Fields = LogFields | (() => LogFields);
interface LogRecord { level: PoolLogLevel; scope: string; event: string; fields: LogFields; time: number; }

const LEVELS: Record<PoolLogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
let minimumLevel: PoolLogLevel = 'info';
export const POOL_LOG_QUEUE_LIMIT = 512;
const NORMAL_QUEUE_LIMIT = 384; // Reserve capacity for warnings and errors.
const BATCH_SIZE = 16;
let queue: LogRecord[] = [];
let head = 0;
let scheduled: NodeJS.Immediate | undefined;
let writing = 0;
let dropped = 0;
const waiters = new Set<() => void>();

function schedule(): void {
    if (!scheduled && !writing) scheduled = setImmediate(drain);
}

function format(record: LogRecord): string {
    const values = Object.entries(record.fields).filter(([, value]) => value !== undefined).map(([key, value]) =>
        `${key}=${typeof value === 'string' ? JSON.stringify(value) : String(value)}`);
    return `${new Date(record.time).toISOString()} ${record.level.toUpperCase()} [${record.scope}] ${record.event}${values.length ? ` ${values.join(' ')}` : ''}\n`;
}

/** Formatting is deferred; asynchronous fd writes also avoid synchronous console/TTY/file I/O. */
function drain(): void {
    scheduled = undefined;
    if (writing) return;
    if (head === queue.length) {
        queue = []; head = 0;
        for (const resolve of waiters) resolve();
        waiters.clear();
        return;
    }
    const batch: LogRecord[] = [];
    if (dropped) {
        batch.push({ level: 'warn', scope: 'logger', event: 'log_records_dropped', time: Date.now(),
            fields: { count: dropped, reason: 'queue_full_or_output_error' } });
        dropped = 0;
    }
    const first = batch[0] || queue[head];
    const fd = first.level === 'warn' || first.level === 'error' ? 2 : 1;
    while (head < queue.length && batch.length < BATCH_SIZE) {
        const record = queue[head];
        if ((record.level === 'warn' || record.level === 'error' ? 2 : 1) !== fd) break;
        batch.push(record); queue[head++] = undefined;
    }
    if (head >= 256) { queue = queue.slice(head); head = 0; }
    writing = batch.length;
    let buffer: Buffer;
    try { buffer = Buffer.from(batch.map(format).join('')); }
    catch { finish(true); return; }
    function finish(failed: boolean): void {
        if (failed) dropped += writing;
        writing = 0;
        if (waiters.size) drain();
        else if (head < queue.length) schedule();
        else { queue = []; head = 0; }
    }
    function write(offset: number): void {
        try {
            writeFd(fd, buffer, offset, buffer.length - offset, null, (error, count) => {
                if (error || count <= 0) { finish(true); return; }
                if (offset + count < buffer.length) write(offset + count);
                else finish(false);
            });
        } catch { finish(true); }
    }
    write(0);
}

/** Used at test/diagnostic boundaries only; mining never waits for the log sink. */
export function flushPoolLogs(): Promise<void> {
    if (!writing && head === queue.length) return Promise.resolve();
    const result = new Promise<void>(resolve => waiters.add(resolve));
    if (scheduled) { clearImmediate(scheduled); scheduled = undefined; }
    drain();
    return result;
}

/** Config is loaded before bootstrap calls this; never print the configuration itself. */
export function configurePoolLogging(value: string = process.env.LOG_LEVEL ?? 'info'): void {
    const level = value.trim().toLowerCase() || 'info';
    if (!Object.hasOwn(LEVELS, level)) {
        throw new Error('LOG_LEVEL must be debug, info, warn or error');
    }
    minimumLevel = level as PoolLogLevel;
}

/** One UTC line per event, with bounded, escaped values safe for grep and container logs. */
export class PoolLogger {
    private readonly repeats = new Map<string, { time: number; suppressed: number }>();
    constructor(private readonly scope: string) {}

    isEnabled(level: PoolLogLevel): boolean { return LEVELS[level] >= LEVELS[minimumLevel]; }
    debug(event: string, fields: Fields = {}): void { this.write('debug', event, fields); }
    info(event: string, fields: Fields = {}): void { this.write('info', event, fields); }
    warn(event: string, fields: Fields = {}): void { this.write('warn', event, fields); }
    error(event: string, fields: Fields = {}): void { this.write('error', event, fields); }

    warnThrottled(event: string, reason: string, fields: () => LogFields, intervalMs = 10000): void {
        if (!this.isEnabled('warn')) return;
        const now = performance.now();
        const key = `${event}:${reason}`;
        const previous = this.repeats.get(key);
        if (previous && now - previous.time < intervalMs) { previous.suppressed++; return; }
        if (!previous && this.repeats.size >= 32) this.repeats.delete(this.repeats.keys().next().value);
        this.repeats.set(key, { time: now, suppressed: 0 });
        this.warn(event, () => ({ ...fields(), suppressed_since_last_log: previous?.suppressed || 0 }));
    }

    private write(level: PoolLogLevel, event: string, fields: Fields): void {
        if (!this.isEnabled(level)) return;
        const limit = level === 'warn' || level === 'error' ? POOL_LOG_QUEUE_LIMIT : NORMAL_QUEUE_LIMIT;
        if (queue.length - head + writing >= limit) { dropped++; return; }
        // Retain only bounded scalar snapshots, never block templates, sockets or unbounded request objects.
        try {
            const values = typeof fields === 'function' ? fields() : fields;
            const snapshot: LogFields = {};
            let count = 0;
            for (const key of Object.keys(values)) {
                if (++count > 40) break;
                const value = values[key];
                snapshot[key] = typeof value === 'string' && value.length > 512 ? `${value.slice(0, 512)}…` : value;
            }
            queue.push({ level, scope: this.scope, event, fields: snapshot, time: Date.now() });
            schedule();
        } catch { dropped++; } // Logging failures must never affect protocol/consensus decisions.
    }
}
