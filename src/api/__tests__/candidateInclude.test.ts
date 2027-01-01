import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';

const mockBatchFindFirst = jest.fn();
const mockCandidateFindUnique = jest.fn();
const mockCandidateUpdate = jest.fn();
const mockCompanyUpsert = jest.fn();
const mockTenantCompanyCreateMany = jest.fn();
const mockEnqueueCrawlJob = jest.fn();
const mockGetQueue = jest.fn();

jest.mock('../../lib/prisma', () => ({
  prisma: {
    crawlBatch: {
      findFirst: (...args: unknown[]) => mockBatchFindFirst(...args),
      update: jest.fn(),
    },
    discoveryCandidate: {
      findUnique: (...args: unknown[]) => mockCandidateFindUnique(...args),
      update: (...args: unknown[]) => mockCandidateUpdate(...args),
    },
    company: {
      upsert: (...args: unknown[]) => mockCompanyUpsert(...args),
      update: jest.fn(),
    },
    tenantCompany: {
      createMany: (...args: unknown[]) => mockTenantCompanyCreateMany(...args),
      updateMany: jest.fn(),
    },
  },
}));

jest.mock('../../middleware/auth', () => ({
  requireAuth: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { sub: 'user-1', tenantId: 'tenant-1' };
    next();
  },
  requireVerified: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

jest.mock('../../lib/queue', () => ({
  getQueue: (...args: unknown[]) => mockGetQueue(...args),
  enqueueCrawlJob: (...args: unknown[]) => mockEnqueueCrawlJob(...args),
}));

jest.mock('../../lib/batchProgress', () => ({
  applyNationwideHold: jest.fn(),
  computeProgress: jest.fn(),
  getBatchCounts: jest.fn(),
  getBatchCountsMany: jest.fn(),
  getReviewCount: jest.fn(),
  getReviewCountsMany: jest.fn(),
  refreshBatchProgress: jest.fn(),
}));

jest.mock('../../services/storage', () => ({ StorageService: {} }));
jest.mock('../../services/export', () => ({ ExportService: {} }));

import batchesRouter from '../routes/batches';

function listen(app: express.Express): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as AddressInfo).port });
    });
  });
}

async function patchInclude(port: number, domain: string): Promise<{ status: number; body: unknown }> {
  const res = await fetch(
    `http://127.0.0.1:${port}/batches/batch-1/candidates/${encodeURIComponent(domain)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'include' }),
    },
  );
  return { status: res.status, body: await res.json() };
}

describe('PATCH include of a contact-only candidate', () => {
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/batches', batchesRouter);
    ({ server, port } = await listen(app));
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockBatchFindFirst.mockResolvedValue({ id: 'batch-1', tenantId: 'tenant-1', templateId: null, searchQuery: {} });
    mockCandidateUpdate.mockResolvedValue({});
  });

  test('sets a .local candidate to KEPT without creating a Company or queueing a crawl', async () => {
    const domain = 'extracted-0123456789abcdef.local';
    mockCandidateFindUnique.mockResolvedValue({
      batchId: 'batch-1',
      domain,
      status: 'REVIEW',
      title: 'АДВОКАТ ДОНКА КОСТОВА',
      decisionSignals: [],
    });

    const { status, body } = await patchInclude(port, domain);

    expect(status).toBe(200);
    expect(body).toEqual({ ok: true, crawlTriggered: false, reason: 'no_website' });
    expect(mockCandidateUpdate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'KEPT' }),
    }));
    expect(mockCompanyUpsert).not.toHaveBeenCalled();
    expect(mockTenantCompanyCreateMany).not.toHaveBeenCalled();
    expect(mockEnqueueCrawlJob).not.toHaveBeenCalled();
    expect(mockGetQueue).not.toHaveBeenCalled();
  });
});
