import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { existsSync } from 'node:fs';

/** TypeORM's documented custom driver constructor, backed solely by Node 26. */
export class NodeSqlite {
  private readonly connection: DatabaseSync;
  constructor(filename: string, options: { readonly?: boolean; fileMustExist?: boolean; timeout?: number } = {}) {
    if (options.fileMustExist && filename !== ':memory:' && !existsSync(filename)) throw new Error('SQLite database does not exist');
    this.connection = new DatabaseSync(filename, {
      readOnly: options.readonly ?? false,
      // Lock waiting belongs to the asynchronous query-runner retry below.
      // A synchronous busy timeout here would stall Stratum and every socket.
      timeout: 0,
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
    });
  }
  prepare(sql: string) {
    const statement = this.connection.prepare(sql);
    const reader = statement.columns().length > 0;
    return {
      reader,
      all: (...parameters: SQLInputValue[]) => statement.all(...parameters).map(row => ({ ...row })),
      get: (...parameters: SQLInputValue[]) => { const row = statement.get(...parameters); return row ? { ...row } : undefined; },
      run: (...parameters: SQLInputValue[]) => {
        const result = statement.run(...parameters);
        return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
      },
    };
  }
  pragma(sql: string, options?: { simple?: boolean }) {
    const statement = this.prepare(`PRAGMA ${sql}`);
    const rows = statement.reader ? statement.all() : [];
    if (!statement.reader) statement.run();
    return options?.simple ? rows[0] && Object.values(rows[0])[0] : rows;
  }
  exec(sql: string) { this.connection.exec(sql); return this; }
  close() { this.connection.close(); }
}
