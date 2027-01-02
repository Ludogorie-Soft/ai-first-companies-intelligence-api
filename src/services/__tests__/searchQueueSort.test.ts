jest.mock('../../lib/prisma', () => ({
  prisma: {},
}));

jest.mock('../startPersonaSearch', () => ({
  assertWeeklyQuota: jest.fn(),
  resolveTemplateId: jest.fn(),
  QuotaExceededError: class QuotaExceededError extends Error {},
}));

import { sortSearchQueueItems } from '../searchQueue';

function item(partial: {
  id: string;
  status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED';
  priority: number;
  createdAt?: string;
  finishedAt?: string | null;
}) {
  const createdAt = new Date(partial.createdAt ?? '2026-01-01T00:00:00.000Z');
  return {
    id: partial.id,
    status: partial.status,
    priority: partial.priority,
    createdAt,
    finishedAt: partial.finishedAt ? new Date(partial.finishedAt) : null,
    updatedAt: createdAt,
  };
}

describe('sortSearchQueueItems', () => {
  it('puts the highest unfinished priority at the top as the next executed item', () => {
    const sorted = sortSearchQueueItems([
      item({ id: 'running-low', status: 'RUNNING', priority: 1 }),
      item({ id: 'queued-mid', status: 'QUEUED', priority: 2 }),
      item({ id: 'done-high', status: 'COMPLETED', priority: 7, finishedAt: '2026-01-02T00:00:00.000Z' }),
      item({ id: 'queued-high', status: 'QUEUED', priority: 5 }),
    ]);

    expect(sorted.map((row) => row.id)).toEqual([
      'queued-high',
      'queued-mid',
      'running-low',
      'done-high',
    ]);
  });

  it('keeps a running item at the top when it still has the highest remaining priority', () => {
    const sorted = sortSearchQueueItems([
      item({ id: 'queued', status: 'QUEUED', priority: 2 }),
      item({ id: 'running', status: 'RUNNING', priority: 9 }),
    ]);

    expect(sorted.map((row) => row.id)).toEqual(['running', 'queued']);
  });
});
