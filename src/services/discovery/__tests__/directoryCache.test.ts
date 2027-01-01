import { memoryDirectoryCache } from '../directories/directoryCache';

describe('directoryCache', () => {
  test('returns a stored payload until it expires', async () => {
    const cache = memoryDirectoryCache();
    await cache.set('match:kid2025:адвокати:', [{ id: '69.10' }], 60_000);
    await expect(cache.get('match:kid2025:адвокати:')).resolves.toEqual([{ id: '69.10' }]);
  });

  test('treats a missing key as a miss', async () => {
    const cache = memoryDirectoryCache();
    await expect(cache.get('missing')).resolves.toBeNull();
  });
});
