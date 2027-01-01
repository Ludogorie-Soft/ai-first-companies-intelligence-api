import { prisma } from '../../../lib/prisma';

export interface DirectoryCacheStore {
  get<T>(key: string): Promise<T | null>;
  set(key: string, payload: unknown, ttlMs: number): Promise<void>;
}

/**
 * Reads a still-fresh DirectoryCache row. Expired rows are treated as a miss
 * so a later write can replace them without a separate cleanup job.
 *
 * Cache failures are non-fatal: the table may not exist until the owner
 * applies the handwritten migration, and a miss only costs another fetch.
 */
let prismaCacheUnavailable = false;
const memoryFallback = memoryDirectoryCache();

function noteCacheFailure(action: 'read' | 'write', err: unknown): void {
  if (prismaCacheUnavailable) return;
  prismaCacheUnavailable = true;
  const message = err instanceof Error ? err.message : String(err);
  // Prisma prints the full query error itself; keep our line short and stop
  // retrying so a missing table does not flood the discovery log.
  console.warn(`[directory-cache] ${action} failed; using memory for this process:`, message.split('\n')[0]);
}

export async function readDirectoryCache<T>(key: string): Promise<T | null> {
  if (prismaCacheUnavailable) return memoryFallback.get<T>(key);
  try {
    const row = await prisma.directoryCache.findUnique({ where: { key } });
    if (!row) return null;
    if (row.expiresAt.getTime() <= Date.now()) return null;
    return row.payload as T;
  } catch (err) {
    noteCacheFailure('read', err);
    return memoryFallback.get<T>(key);
  }
}

export async function writeDirectoryCache(
  key: string,
  payload: unknown,
  ttlMs: number,
): Promise<void> {
  if (prismaCacheUnavailable) {
    await memoryFallback.set(key, payload, ttlMs);
    return;
  }
  try {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);
    await prisma.directoryCache.upsert({
      where:  { key },
      create: { key, payload: payload as object, fetchedAt: now, expiresAt },
      update: { payload: payload as object, fetchedAt: now, expiresAt },
    });
  } catch (err) {
    noteCacheFailure('write', err);
    await memoryFallback.set(key, payload, ttlMs);
  }
}

export const prismaDirectoryCache: DirectoryCacheStore = {
  get: readDirectoryCache,
  set: writeDirectoryCache,
};

/** In-memory store for unit tests — never talks to the database. */
export function memoryDirectoryCache(): DirectoryCacheStore {
  const rows = new Map<string, { payload: unknown; expiresAt: number }>();
  return {
    async get<T>(key: string): Promise<T | null> {
      const row = rows.get(key);
      if (!row || row.expiresAt <= Date.now()) return null;
      return row.payload as T;
    },
    async set(key: string, payload: unknown, ttlMs: number): Promise<void> {
      rows.set(key, { payload, expiresAt: Date.now() + ttlMs });
    },
  };
}
