const mockFindUnique = jest.fn();
const mockUpdate = jest.fn();

jest.mock('../prisma', () => ({
  prisma: {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
      crawlBatch: {
        findUnique: (...args: unknown[]) => mockFindUnique(...args),
        update: (...args: unknown[]) => mockUpdate(...args),
      },
    }),
  },
}));

import { finishNationwideRegion } from '../nationwideRegionState';

describe('finishNationwideRegion — directory Google fallback', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUpdate.mockResolvedValue({});
  });

  test('searchDisabled leaves pending regions runnable instead of aborting them', async () => {
    mockFindUnique.mockResolvedValue({
      searchQuery: {
        persona: 'адвокати',
        location: 'цяла българия',
        nationwide: true,
        budgetRemaining: 50,
        regionsTotal: 3,
        regionsFinished: 0,
        regionStatus: { varna: 'running', burgas: 'pending', ruse: 'pending' },
      },
    });

    const result = await finishNationwideRegion('batch-1', 'varna', {
      status: 'failed',
      used: 0,
      claimed: 10,
      error: 'Google search was blocked or skipped for every discovery query.',
      searchDisabled: true,
    });

    expect(result.providerAbort).toBe(false);
    expect(result.allDone).toBe(false);
    const written = mockUpdate.mock.calls[0][0].data.searchQuery;
    expect(written.searchDisabled).toBe(true);
    expect(written.regionStatus.burgas).toBe('pending');
    expect(written.regionStatus.ruse).toBe('pending');
    expect(written.providerAbort).toBeUndefined();
  });
});
