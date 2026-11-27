import { DataSource } from 'typeorm';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeSqlite } from './node-sqlite';
import { InitialPoolSchema1795737600000 } from './initial-schema.migration';
import legacy from '../../test/fixtures/legacy-schema.json';

describe('explicit original database migration', () => {
  it('adopts all original tables without losing rows, is idempotent and supports backup restoration', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'solo-schema-'));
    const file = join(directory, 'legacy.sqlite'), backup = join(directory, 'backup.sqlite');
    try {
      const old = new DatabaseSync(file);
      for (const entry of legacy.schema) old.exec(entry.sql);
      for (const [table, rows] of Object.entries(legacy.rows)) for (const row of rows) {
        const keys = Object.keys(row), values = Object.values(row);
        old.prepare(`INSERT INTO "${table}" (${keys.map(k => `"${k}"`).join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...values);
      }
      old.close(); copyFileSync(file, backup);
      const open = () => new DataSource({ type: 'better-sqlite3', driver: NodeSqlite, database: file,
        synchronize: false, migrations: [InitialPoolSchema1795737600000], migrationsRun: true }).initialize();
      for (let iteration = 0; iteration < 2; iteration++) {
        const database = await open();
        try {
          for (const [table, rows] of Object.entries(legacy.rows)) expect(await database.query(`SELECT * FROM "${table}"`)).toEqual(rows);
          expect(await database.query('SELECT COUNT(*) AS count FROM migrations')).toEqual([{ count: 1 }]);
        } finally { await database.destroy(); }
      }
      copyFileSync(backup, file);
      const restored = new DatabaseSync(file);
      try { expect(restored.prepare('SELECT COUNT(*) AS count FROM client_entity').get().count).toBe(1); } finally { restored.close(); }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it('rejects an unknown partial schema without deleting the original data', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'solo-schema-bad-'));
    const file = join(directory, 'partial.sqlite');
    try {
      const original = new DatabaseSync(file); original.exec('CREATE TABLE client_entity (sentinel TEXT); INSERT INTO client_entity VALUES (\'keep\')'); original.close();
      const database = new DataSource({ type: 'better-sqlite3', driver: NodeSqlite, database: file, synchronize: false,
        migrations: [InitialPoolSchema1795737600000], migrationsRun: true });
      await expect(database.initialize()).rejects.toThrow('partial');
      if (database.isInitialized) await database.destroy();
      const check = new DatabaseSync(file); try { expect(check.prepare('SELECT sentinel FROM client_entity').get().sentinel).toBe('keep'); } finally { check.close(); }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
