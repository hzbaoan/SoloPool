import fs = require('fs');

/** Exercise real batching/formatting while keeping diagnostic assertions readable. */
export function capturePoolLogWrites(): jest.SpyInstance {
    return jest.spyOn(fs, 'write').mockImplementation(((fd, buffer, offset, length, _position, callback) => {
        if (fd !== 1 && fd !== 2) throw new Error('Unexpected diagnostic file descriptor');
        for (const line of (buffer as Buffer).subarray(offset, offset + length).toString('utf8').trimEnd().split('\n')) {
            if (line.includes(' WARN ')) console.warn(line);
            else if (line.includes(' ERROR ')) console.error(line);
            else console.log(line);
        }
        callback(null, length, buffer);
    }) as typeof fs.write);
}
