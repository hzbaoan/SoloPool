import { NotFoundException } from '@nestjs/common';

import { ClientController } from './client.controller';

describe('ClientController worker sessions', () => {
  let controller: ClientController;
  let clients: { getBySessionId: jest.Mock };
  let statistics: { getChartDataForSession: jest.Mock };

  beforeEach(() => {
    clients = { getBySessionId: jest.fn() };
    statistics = { getChartDataForSession: jest.fn() };
    controller = new ClientController(clients as any, statistics as any, {} as any);
  });

  it('throws HTTP 404 for an unknown session and does not query its chart', async () => {
    clients.getBySessionId.mockResolvedValue(null);

    await expect(controller.getWorkerInfo('address', 'worker', 'session'))
      .rejects.toBeInstanceOf(NotFoundException);
    expect(statistics.getChartDataForSession).not.toHaveBeenCalled();
  });

  it('returns an existing session with its chart', async () => {
    const startTime = new Date('2026-11-25T00:00:00.000Z');
    clients.getBySessionId.mockResolvedValue({
      address: 'address', clientName: 'worker', sessionId: 'session',
      bestDifficulty: 42.75, startTime,
    });
    statistics.getChartDataForSession.mockResolvedValue([{ label: 'time', data: 100 }]);

    await expect(controller.getWorkerInfo('address', 'worker', 'session')).resolves.toEqual({
      sessionId: 'session', name: 'worker', bestDifficulty: 42,
      chartData: [{ label: 'time', data: 100 }], startTime,
    });
    expect(statistics.getChartDataForSession).toHaveBeenCalledWith('address', 'worker', 'session');
  });
});

describe('ClientController address summary', () => {
  it('maps workers synchronously without changing values or order', async () => {
    const startTime = new Date('2026-11-26T00:00:00.000Z');
    const updatedAt = new Date('2026-11-26T00:01:00.000Z');
    const workers = Array.from({ length: 3 }, (_, index) => ({
      sessionId: String(index), clientName: 'worker', bestDifficulty: 42.75 + index,
      hashRate: index * 100, startTime, updatedAt,
    }));
    const controller = new ClientController({ getByAddress: async () => workers } as any, {} as any,
      { getStatistics: async () => ({ bestDifficulty: 99 }) } as any);
    await expect(controller.getClientInfo('address')).resolves.toEqual({
      bestDifficulty: 99, workersCount: 3, workers: workers.map(worker => ({
        sessionId: worker.sessionId, name: worker.clientName,
        bestDifficulty: worker.bestDifficulty.toFixed(2), hashRate: worker.hashRate,
        startTime, lastSeen: updatedAt,
      })),
    });
  });
});
