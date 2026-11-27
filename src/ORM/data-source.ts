import { DataSource, type DataSourceOptions } from 'typeorm';

/** Preserve bounded SQLite lock waiting without blocking the Node event loop. */
export async function createPoolDataSource(options: DataSourceOptions): Promise<DataSource> {
  const dataSource = new DataSource(options);
  const createRunner = dataSource.driver.createQueryRunner.bind(dataSource.driver);
  const installed = new WeakSet<object>();
  const timeout = options.type === 'better-sqlite3' ? options.timeout ?? 30000 : 30000;
  dataSource.driver.createQueryRunner = (...args) => {
    const runner = createRunner(...args);
    if (!installed.has(runner)) {
      installed.add(runner);
      const query = runner.query.bind(runner);
      runner.query = async (...parameters) => {
        const deadline = performance.now() + timeout;
        let attempts = 0;
        while (true) {
          try { return await query(...parameters); }
          catch (error) {
            const code = Number(error?.driverError?.errcode ?? error?.errcode) & 255;
            if (![5, 6].includes(code) || performance.now() >= deadline) throw error;
            await new Promise(resolve => setTimeout(resolve, Math.min(25, 2 ** Math.min(attempts++, 5))));
          }
        }
      };
    }
    return runner;
  };
  return dataSource.initialize();
}
