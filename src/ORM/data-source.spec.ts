import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPoolDataSource } from './data-source';
import { NodeSqlite } from './node-sqlite';

describe('nonblocking SQLite contention', () => {
  it('lets timers and mining work run while a writer is locked, then completes the original write', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'solo-sqlite-lock-'));
    const file = join(directory, 'locked.sqlite');
    const source = await createPoolDataSource({ type: 'better-sqlite3', driver: NodeSqlite, database: file, timeout: 1000 });
    let blocker: DatabaseSync;
    try {
      await source.query('CREATE TABLE probe (value INTEGER)');
      blocker = new DatabaseSync(file); blocker.exec('BEGIN IMMEDIATE');
      let heartbeat = false;
      const timer = setTimeout(() => { heartbeat = true; blocker.exec('ROLLBACK'); }, 25);
      try { await source.query('INSERT INTO probe VALUES (?)', [42]); } finally { clearTimeout(timer); }
      expect(heartbeat).toBe(true);
      expect(await source.query('SELECT value FROM probe')).toEqual([{ value: 42 }]);
    } finally { blocker?.close(); await source.destroy(); rmSync(directory, { recursive: true, force: true }); }
  });
});
