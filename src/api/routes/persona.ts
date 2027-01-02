import { Router, Request, Response } from 'express';
import { requireAuth, requireVerified } from '../../middleware/auth';
import { parsePersonaSearchInput } from '../../services/personaSearchInput';
import { enqueueSearchQueueItem, QuotaExceededError } from '../../services/searchQueue';

const router = Router();

/**
 * @openapi
 * /api/persona-searches:
 *   post:
 *     summary: Add a persona search to the priority queue (does not start crawling)
 *     tags: [Persona]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [persona, location]
 *             properties:
 *               persona:
 *                 type: string
 *                 example: "детски градини"
 *               location:
 *                 type: string
 *                 description: One of the 28 oblast location strings, or "all" for nationwide
 *                 example: "област Ловеч"
 *               keywords:
 *                 type: string
 *                 example: "частни"
 *               maxResults:
 *                 type: integer
 *                 description: >
 *                   Single oblast — one of 10, 20, 30, 50 (default 20).
 *                   Nationwide ("all") — one of 50, 100, 200, 300, 500 (default 50); country-wide total.
 *               emailLanguage:
 *                 type: string
 *                 enum: [bg, en, website]
 *                 default: bg
 *               includeAiEmail:
 *                 type: boolean
 *                 default: false
 *               searchSocialNetworks:
 *                 type: boolean
 *                 default: false
 *               priority:
 *                 type: integer
 *                 default: 0
 *                 description: Higher number is processed sooner by the scheduler.
 *     responses:
 *       201:
 *         description: Search added to the priority list
 *       400:
 *         description: Validation error
 *       429:
 *         description: Weekly quota exceeded
 */
router.post('/', requireAuth, requireVerified, async (req: Request, res: Response): Promise<void> => {
  const parsed = parsePersonaSearchInput(req.body as Record<string, unknown>);
  if (!parsed.ok) {
    res.status(parsed.error.status).json(parsed.error.body);
    return;
  }

  try {
    const item = await enqueueSearchQueueItem(req.user.tenantId, parsed.value);
    res.status(201).json({
      id: item.id,
      item,
      message: 'Search added to the priority list',
    });
  } catch (err) {
    if (err instanceof QuotaExceededError) {
      res.status(429).json({
        error: 'Weekly quota exceeded',
        quota: err.quota,
        used: err.used,
        requested: err.requested,
      });
      return;
    }
    console.error('[persona/create]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
