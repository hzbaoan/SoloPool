import fs = require('node:fs');
import { configurePoolLogging, flushPoolLogs, PoolLogger, POOL_LOG_QUEUE_LIMIT } from './pool-logger';
import { capturePoolLogWrites } from '../../test/helpers/logging';

describe('PoolLogger', () => {
    const logger = new PoolLogger('test');
    beforeEach(() => {
        configurePoolLogging('info');
        jest.spyOn(console, 'log').mockImplementation();
        jest.spyOn(console, 'warn').mockImplementation();
        jest.spyOn(console, 'error').mockImplementation();
        capturePoolLogWrites();
    });
    afterEach(async () => { await flushPoolLogs(); configurePoolLogging('info'); jest.restoreAllMocks(); jest.useRealTimers(); });

    it('writes UTC timestamps, stable event names and scalar correlation fields', async () => {
        logger.info('job_sent', { job_id: 'a', template_id: '9', clean_jobs: true, height: 101, missing: undefined, value: 123n });
        expect(fs.write).not.toHaveBeenCalled();
        await Promise.resolve();
        expect(fs.write).not.toHaveBeenCalled();
        await flushPoolLogs();
        expect(console.log).toHaveBeenCalledWith(expect.stringMatching(
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z INFO \[test\] job_sent job_id="a" template_id="9" clean_jobs=true height=101 value=123$/));
    });

    it('filters verbose events and routes warnings/errors to their respective sinks', async () => {
        logger.debug('hidden');
        expect(console.log).not.toHaveBeenCalled();
        configurePoolLogging(' WARN ');
        logger.info('hidden');
        logger.warn('share_rejected');
        logger.error('submit_failed');
        await flushPoolLogs();
        expect(console.log).not.toHaveBeenCalled();
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('WARN [test] share_rejected'));
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining('ERROR [test] submit_failed'));
        configurePoolLogging('debug');
        logger.debug('visible');
        await flushPoolLogs();
        expect(console.log).toHaveBeenCalledWith(expect.stringContaining('DEBUG [test] visible'));
    });

    it('escapes miner-controlled line breaks and terminal control codes and bounds long values', async () => {
        logger.warn('bad_request', { ua: 'miner\r\nFORGED\u001b[31m', nonce: 'f'.repeat(2000) });
        await flushPoolLogs();
        const line = (console.warn as jest.Mock).mock.calls[0][0];
        // biome-ignore lint/suspicious/noControlCharactersInRegex: The assertion must detect literal log control characters.
        expect(line).not.toMatch(/[\r\n\u001b]/);
        expect(line).toContain('miner\\r\\nFORGED\\u001b[31m');
        expect(line).toContain(`nonce="${'f'.repeat(512)}…"`);
        expect(line.length).toBeLessThan(800);
    });

    it('validates levels and treats an empty value as info', () => {
        expect(() => configurePoolLogging('verbose')).toThrow('LOG_LEVEL');
        configurePoolLogging('');
        expect(logger.isEnabled('info')).toBe(true);
        expect(logger.isEnabled('debug')).toBe(false);
    });

    it('does not build disabled fields and isolates a failed diagnostic field builder', async () => {
        const disabled = jest.fn(() => ({ value: 'unused' }));
        logger.debug('disabled', disabled);
        expect(disabled).not.toHaveBeenCalled();
        expect(() => logger.info('invalid', () => { throw new Error('diagnostic only'); })).not.toThrow();
        logger.info('still_running');
        await flushPoolLogs();
        expect(console.log).toHaveBeenCalledWith(expect.stringContaining('still_running'));
    });

    it('bounds a blocked sink, reserves warning capacity and reports dropped records', async () => {
        configurePoolLogging('debug');
        const writer = fs.write as unknown as jest.Mock;
        const normalWrite = writer.getMockImplementation();
        let release: () => void;
        writer.mockImplementation((_fd, buffer, _offset, length, _position, callback) => {
            release = () => callback(null, length, buffer);
        });
        logger.info('blocked');
        const pending = flushPoolLogs();
        const fields = jest.fn(() => ({ value: 'bounded' }));
        for (let i = 0; i < 2000; i++) logger.debug('burst', fields);
        logger.warn('important_warning');
        expect(fields.mock.calls.length).toBeLessThan(POOL_LOG_QUEUE_LIMIT);
        expect(writer).toHaveBeenCalledTimes(1);
        writer.mockImplementation(normalWrite);
        release();
        await pending;
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('important_warning'));
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('log_records_dropped'));
        expect((console.log as jest.Mock).mock.calls.length).toBeLessThan(POOL_LOG_QUEUE_LIMIT);
    });

    it('handles partial writes and output errors without throwing into mining code', async () => {
        const writer = fs.write as unknown as jest.Mock;
        const normalWrite = writer.getMockImplementation();
        const chunks: Buffer[] = [];
        writer.mockImplementation((_fd, buffer, offset, length, _position, callback) => {
            const count = Math.min(7, length);
            chunks.push(buffer.subarray(offset, offset + count));
            callback(null, count, buffer);
        });
        logger.info('partial', { value: '矿机' });
        await flushPoolLogs();
        expect(Buffer.concat(chunks).toString('utf8')).toContain('partial value="矿机"\n');
        writer.mockImplementationOnce((_fd, _buffer, _offset, _length, _position, callback) => callback(new Error('EPIPE'), 0));
        logger.info('broken_sink');
        await flushPoolLogs();
        writer.mockImplementation(normalWrite);
        logger.info('recovered');
        await flushPoolLogs();
        expect(console.log).toHaveBeenCalledWith(expect.stringContaining('recovered'));
    });

    it('rate limits repeated reasons without building suppressed fields', async () => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'clearImmediate'] });
        const fields = jest.fn(() => ({ reason: 'low_difficulty' }));
        logger.warnThrottled('share_rejected', 'low_difficulty', fields);
        for (let i = 0; i < 100; i++) logger.warnThrottled('share_rejected', 'low_difficulty', fields);
        expect(fields).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(10000);
        logger.warnThrottled('share_rejected', 'low_difficulty', fields);
        await flushPoolLogs();
        expect(fields).toHaveBeenCalledTimes(2);
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('suppressed_since_last_log=100'));
    });
});
