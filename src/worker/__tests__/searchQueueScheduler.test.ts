const mockFindMany = jest.fn();
const mockFindFirst = jest.fn();
const mockFindUnique = jest.fn();
const mockUpdate = jest.fn();
const mockUpdateMany = jest.fn();
const mockBatchFindUnique = jest.fn();
const mockStartPersonaSearch = jest.fn();
const mockEnqueueNextNationwideRegion = jest.fn();
const mockGetBatchCounts = jest.fn();

jest.mock('../../lib/prisma', () => ({
  prisma: {
    searchQueueItem: {
      findMany: (...args: unknown[]) => mockFindMany(...args),
      findFirst: (...args: unknown[]) => mockFindFirst(...args),
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
      update: (...args: unknown[]) => mockUpdate(...args),
      updateMany: (...args: unknown[]) => mockUpdateMany(...args),
    },
    crawlBatch: {
      findUnique: (...args: unknown[]) => mockBatchFindUnique(...args),
    },
  },
}));

jest.mock('../../services/startPersonaSearch', () => ({
  startPersonaSearch: (...args: unknown[]) => mockStartPersonaSearch(...args),
  enqueueNextNationwideRegion: (...args: unknown[]) => mockEnqueueNextNationwideRegion(...args),
  QuotaExceededError: class QuotaExceededError extends Error {
    quota = 0;
    used = 0;
    requested = 0;
  },
}));

jest.mock('../../lib/batchProgress', () => ({
  getBatchCounts: (...args: unknown[]) => mockGetBatchCounts(...args),
}));

import { tickSearchQueue } from '../searchQueueScheduler';

describe('tickSearchQueue', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindMany.mockResolvedValue([]);
    mockFindFirst.mockResolvedValue(null);
    mockUpdateMany.mockResolvedValue({ count: 1 });
    mockUpdate.mockResolvedValue({});
    mockEnqueueNextNationwideRegion.mockResolvedValue('благоевград');
    mockGetBatchCounts.mockResolvedValue({ total: 0, done: 0 });
  });

  it('starts the highest-priority queued item when nothing is running', async () => {
    mockFindMany
      .mockResolvedValueOnce([]) // recoverOrphanedRunning
      .mockResolvedValueOnce([]) // syncRunningItems
      .mockResolvedValueOnce([{ id: 'item-hi' }]); // post-claim running check
    mockFindFirst
      .mockResolvedValueOnce(null) // alreadyRunning
      .mockResolvedValueOnce({ id: 'item-hi' }); // next queued
    mockFindUnique.mockResolvedValue({
      id: 'item-hi',
      tenantId: 'tenant-1',
      persona: 'детски градини',
      location: 'област Ловеч',
      keywords: '',
      maxResults: 20,
      templateId: null,
      emailLanguage: 'bg',
      includeAiEmail: false,
      searchSocialNetworks: false,
      forceRecrawl: false,
      priority: 10,
      status: 'RUNNING',
    });
    mockStartPersonaSearch.mockResolvedValue({ batchId: 'batch-1' });

    const result = await tickSearchQueue();

    expect(result).toEqual({ action: 'started', itemId: 'item-hi', batchId: 'batch-1' });
    expect(mockStartPersonaSearch).toHaveBeenCalledWith(expect.objectContaining({
      persona: 'детски градини',
      location: 'област Ловеч',
    }));
    expect(mockFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: 'QUEUED' },
      orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
    }));
  });

  it('waits while a running batch is still processing', async () => {
    mockFindMany
      .mockResolvedValueOnce([]) // recover
      .mockResolvedValueOnce([{ id: 'run-1', batchId: 'batch-1', startedAt: new Date() }]);
    mockBatchFindUnique.mockResolvedValue({ status: 'PROCESSING' });

    const result = await tickSearchQueue();

    expect(result).toEqual({ action: 'waiting', itemId: 'run-1', batchId: 'batch-1' });
    expect(mockStartPersonaSearch).not.toHaveBeenCalled();
  });

  it('marks a finished batch completed and then starts the next item', async () => {
    mockFindMany
      .mockResolvedValueOnce([]) // recover
      .mockResolvedValueOnce([{ id: 'run-1', batchId: 'batch-done' }])
      .mockResolvedValueOnce([{ id: 'item-next' }]);
    mockBatchFindUnique.mockResolvedValue({ status: 'COMPLETED' });
    mockFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'item-next' });
    mockFindUnique.mockResolvedValue({
      id: 'item-next',
      tenantId: 'tenant-1',
      persona: 'аптеки',
      location: 'област Варна',
      keywords: '',
      maxResults: 10,
      templateId: null,
      emailLanguage: 'bg',
      includeAiEmail: false,
      searchSocialNetworks: false,
      forceRecrawl: false,
      priority: 1,
      status: 'RUNNING',
    });
    mockStartPersonaSearch.mockResolvedValue({ batchId: 'batch-2' });

    const result = await tickSearchQueue();

    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'run-1' },
      data: expect.objectContaining({ status: 'COMPLETED' }),
    }));
    expect(result.action).toBe('started');
    expect(result.batchId).toBe('batch-2');
  });

  it('starts only the first nationwide region instead of all 28 at once', async () => {
    mockFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'bg-1' }]);
    mockFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'bg-1' });
    mockFindUnique.mockResolvedValue({
      id: 'bg-1',
      tenantId: 'tenant-1',
      persona: 'аптеки',
      location: 'all',
      keywords: '',
      maxResults: 50,
      templateId: null,
      emailLanguage: 'bg',
      includeAiEmail: false,
      searchSocialNetworks: false,
      forceRecrawl: false,
      priority: 3,
      status: 'RUNNING',
      batchId: null,
    });
    mockStartPersonaSearch.mockResolvedValue({ batchId: 'batch-bg' });

    const result = await tickSearchQueue();

    expect(result).toEqual({ action: 'started', itemId: 'bg-1', batchId: 'batch-bg' });
    expect(mockEnqueueNextNationwideRegion).toHaveBeenCalledWith(
      'batch-bg',
      expect.objectContaining({ persona: 'аптеки', location: 'all' }),
    );
  });

  it('pauses a nationwide search after a region when a higher-priority job is waiting', async () => {
    mockFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{
        id: 'bg-run',
        tenantId: 'tenant-1',
        persona: 'аптеки',
        keywords: '',
        maxResults: 50,
        templateId: null,
        emailLanguage: 'bg',
        includeAiEmail: false,
        searchSocialNetworks: false,
        forceRecrawl: false,
        priority: 2,
        batchId: 'batch-bg',
        startedAt: new Date(),
      }])
      .mockResolvedValueOnce([{ id: 'urgent' }]);
    mockBatchFindUnique.mockResolvedValue({
      status: 'PROCESSING',
      searchQuery: {
        nationwide: true,
        sequentialRegions: true,
        currentRegionId: null,
        regionsFinished: 7,
        regionsTotal: 28,
        regionStatus: { благоевград: 'done' },
      },
    });
    mockFindFirst
      .mockResolvedValueOnce({ id: 'urgent-queued' }) // higher priority waiting
      .mockResolvedValueOnce(null) // alreadyRunning after pause
      .mockResolvedValueOnce({ id: 'urgent' });
    mockFindUnique.mockResolvedValue({
      id: 'urgent',
      tenantId: 'tenant-1',
      persona: 'зъболекари',
      location: 'област Ловеч',
      keywords: '',
      maxResults: 10,
      templateId: null,
      emailLanguage: 'bg',
      includeAiEmail: false,
      searchSocialNetworks: false,
      forceRecrawl: false,
      priority: 9,
      status: 'RUNNING',
      batchId: null,
    });
    mockStartPersonaSearch.mockResolvedValue({ batchId: 'batch-urgent' });

    const result = await tickSearchQueue();

    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'bg-run' },
      data: { status: 'QUEUED' },
    }));
    expect(mockEnqueueNextNationwideRegion).not.toHaveBeenCalled();
    expect(result).toEqual({ action: 'started', itemId: 'urgent', batchId: 'batch-urgent' });
  });
});
