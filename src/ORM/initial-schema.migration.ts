import type { MigrationInterface, QueryRunner } from 'typeorm';
import { LEGACY_SCHEMA } from './legacy-schema';

/** Adopt only the known original schema; never infer destructive changes. */
export class InitialPoolSchema1795737600000 implements MigrationInterface {
  name = 'InitialPoolSchema1795737600000';
  async up(runner: QueryRunner): Promise<void> {
    const expectedTables = LEGACY_SCHEMA.schema.filter(item => item.type === 'table');
    const existing: { name: string }[] = await runner.query("SELECT name FROM sqlite_master WHERE type='table'");
    const names = new Set(existing.map(item => item.name));
    const present = expectedTables.filter(item => names.has(item.name));
    if (present.length !== 0 && present.length !== expectedTables.length) throw new Error('Unsupported partial SoloPool database schema; restore a backup before migrating');
    if (!present.length) {
      for (const table of expectedTables) await runner.query(table.sql);
    }
    for (const table of expectedTables) {
      const actual: Record<string, unknown>[] = await runner.query(`PRAGMA table_info("${table.name}")`);
      const expected = LEGACY_SCHEMA.columns[table.name as keyof typeof LEGACY_SCHEMA.columns];
      if (actual.length !== expected.length || expected.some((column, index) => {
        const row = actual[index];
        return !row || ['name', 'type', 'notnull', 'pk', 'dflt_value'].some(key => (row[key] ?? null) !== (column[key as keyof typeof column] ?? null));
      })) throw new Error(`Unsupported SoloPool schema for ${table.name}; migration will not rewrite unknown columns`);
    }
    for (const index of LEGACY_SCHEMA.schema.filter(item => item.type === 'index')) {
      const found = await runner.query("SELECT sql FROM sqlite_master WHERE type='index' AND name=?", [index.name]);
      if (!found.length) await runner.query(index.sql);
      else if (String(found[0].sql).replace(/\s+/g, ' ').trim() !== index.sql.replace(/\s+/g, ' ').trim()) throw new Error(`Unsupported index definition: ${index.name}`);
    }
    const integrity = await runner.query('PRAGMA quick_check');
    if (integrity.length !== 1 || Object.values(integrity[0])[0] !== 'ok') throw new Error('SQLite integrity check failed');
  }
  async down(): Promise<void> { throw new Error('Restore the verified pre-migration backup to roll back; automatic data deletion is disabled'); }
}
