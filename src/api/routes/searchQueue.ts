import { Router, Request, Response } from 'express';
import { requireAuth, requireVerified } from '../../middleware/auth';
import {
  deleteSearchQueueItem,
  listSearchQueue,
  moveSearchQueueItem,
  QuotaExceededError,
  reorderSearchQueue,
  SearchQueueMutationError,
  updateSearchQueueItem,
} from '../../services/searchQueue';

const router = Router();

function handleMutationError(err: unknown, res: Response): boolean {
  if (err instanceof SearchQueueMutationError) {
    res.status(err.status).json({ error: err.message });
    return true;
  }
  if (err instanceof QuotaExceededError) {
    res.status(429).json({
      error: 'Weekly quota exceeded',
      quota: err.quota,
      used: err.used,
      requested: err.requested,
    });
    return true;
  }
  return false;
}

/**
 * @openapi
 * /api/search-queue:
 *   get:
 *     summary: List persona searches. Unfinished items are highest-priority first.
 *     tags: [SearchQueue]
 *     responses:
 *       200:
 *         description: Queue items for the current tenant
 */
router.get('/', requireAuth, requireVerified, async (req: Request, res: Response): Promise<void> => {
  try {
    const items = await listSearchQueue(req.user.tenantId);
    res.json(items);
  } catch (err) {
    console.error('[search-queue/list]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /api/search-queue/reorder:
 *   post:
 *     summary: Reorder queued searches. First id gets the highest priority number.
 *     tags: [SearchQueue]
 */
router.post('/reorder', requireAuth, requireVerified, async (req: Request, res: Response): Promise<void> => {
  const orderedIds = (req.body as { orderedIds?: unknown }).orderedIds;
  try {
    const items = await reorderSearchQueue(req.user.tenantId, orderedIds as string[]);
    res.json(items);
  } catch (err) {
    if (handleMutationError(err, res)) return;
    console.error('[search-queue/reorder]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /api/search-queue/{id}:
 *   patch:
 *     summary: Update a queued search (fields and/or priority)
 *     tags: [SearchQueue]
 */
router.patch('/:id', requireAuth, requireVerified, async (req: Request, res: Response): Promise<void> => {
  try {
    const item = await updateSearchQueueItem(req.user.tenantId, String(req.params.id), req.body as Record<string, unknown>);
    res.json(item);
  } catch (err) {
    if (handleMutationError(err, res)) return;
    console.error('[search-queue/update]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /api/search-queue/{id}/move:
 *   post:
 *     summary: Move a queued search up or down in priority
 *     tags: [SearchQueue]
 */
router.post('/:id/move', requireAuth, requireVerified, async (req: Request, res: Response): Promise<void> => {
  const direction = (req.body as { direction?: unknown }).direction;
  if (direction !== 'up' && direction !== 'down') {
    res.status(400).json({ error: 'direction must be "up" or "down"' });
    return;
  }
  try {
    const items = await moveSearchQueueItem(req.user.tenantId, String(req.params.id), direction);
    res.json(items);
  } catch (err) {
    if (handleMutationError(err, res)) return;
    console.error('[search-queue/move]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /api/search-queue/{id}:
 *   delete:
 *     summary: Delete a search queue item that is not currently running
 *     tags: [SearchQueue]
 */
router.delete('/:id', requireAuth, requireVerified, async (req: Request, res: Response): Promise<void> => {
  try {
    await deleteSearchQueueItem(req.user.tenantId, String(req.params.id));
    res.status(204).send();
  } catch (err) {
    if (handleMutationError(err, res)) return;
    console.error('[search-queue/delete]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
