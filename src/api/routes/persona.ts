import { Router, Request, Response } from 'express';
import { prisma } from '../../lib/prisma';
import { getQueue, enqueueDiscoverJob } from '../../lib/queue';
import { requireAuth, requireVerified } from '../../middleware/auth';
import { buildDiscoveryKey } from '../../services/discovery/discoveryKey';
import { parseEmailLanguage } from '../../lib/emailLanguage';
import { parseIncludeAiEmail } from '../../lib/includeAiEmail';
import { parseSearchSocialNetworks } from '../../lib/searchSocialNetworks';
import {
  BULGARIAN_OBLASTS,
  OBLAST_MAX_RESULTS,
  NATIONWIDE_MAX_RESULTS,
  allowedMaxResultsFor,
  isNationwideLocation,
  isValidOblastLocation,
  findOblastByLocation,
  nationwideDisplayName,
  parseAllowedMaxResults,
} from '../../services/discovery/oblasts';
import type { NationwideSearchQuery, RegionRunStatus } from '../../lib/nationwideBudget';

const router = Router();

/**
 * @openapi
 * /api/persona-searches:
 *   post:
 *     summary: Start a persona-based lead discovery search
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
 *                 description: Language for Email Subject, Outreach Message, and Campaign Email
 *               includeAiEmail:
 *                 type: boolean
 *                 default: false
 *                 description: Generate AI Имейл / campaign email after crawl. Default skip; profile and services are still stored.
 *               searchSocialNetworks:
 *                 type: boolean
 *                 default: false
 *                 description: Google-search missing social-network links when they are not on the company website. Default skip; website social links are still stored.
 *     responses:
 *       201:
 *         description: Search started, batch created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 batchId: { type: string }
 *                 message: { type: string }
 *       400:
 *         description: Validation error
 *       429:
 *         description: Weekly quota exceeded
 */
router.post('/', requireAuth, requireVerified, async (req: Request, res: Response): Promise<void> => {
  const { persona, location, keywords, maxResults: rawMax, force_recrawl, templateId: rawTemplateId, emailLanguage: rawEmailLanguage, includeAiEmail: rawIncludeAiEmail, searchSocialNetworks: rawSearchSocialNetworks } = req.body as {
    persona?: string;
    location?: string;
    keywords?: string;
    maxResults?: number;
    force_recrawl?: boolean;
    templateId?: string;
    emailLanguage?: string;
    includeAiEmail?: boolean | string;
    searchSocialNetworks?: boolean | string;
  };
  const emailLanguage = parseEmailLanguage(rawEmailLanguage);
  const includeAiEmail = parseIncludeAiEmail(rawIncludeAiEmail);
  const searchSocialNetworks = parseSearchSocialNetworks(rawSearchSocialNetworks);

  if (!persona?.trim() || !location?.trim()) {
    res.status(400).json({ error: 'persona and location are required' });
    return;
  }

  const locationRaw = location.trim();
  const nationwide = isNationwideLocation(locationRaw);

  if (!nationwide && !isValidOblastLocation(locationRaw)) {
    res.status(400).json({
      error: 'location must be one of the 28 Bulgarian oblasts or "all"',
      allowed: BULGARIAN_OBLASTS.map((o) => o.location),
    });
    return;
  }

  const defaultMax = nationwide ? 50 : 20;
  const allowedCaps = allowedMaxResultsFor(nationwide);
  const maxResults = parseAllowedMaxResults(rawMax ?? defaultMax, nationwide);
  if (maxResults === null) {
    res.status(400).json({
      error: `maxResults must be one of: ${allowedCaps.join(', ')}`,
      allowed: [...allowedCaps],
      nationwide,
      oblastAllowed: [...OBLAST_MAX_RESULTS],
      nationwideAllowed: [...NATIONWIDE_MAX_RESULTS],
    });
    return;
  }

  const tenantId = req.user.tenantId;

  try {
    // Quota check against the requested maxResults (country total when nationwide)
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });

    const oneWeekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    if (tenant.usageResetAt < oneWeekAgo) {
      await prisma.tenant.update({
        where: { id: tenantId },
        data: { weeklyUsage: 0, usageResetAt: new Date() },
      });
      tenant.weeklyUsage = 0;
    }

    if (tenant.weeklyUsage + maxResults > tenant.weeklyQuota) {
      res.status(429).json({
        error: 'Weekly quota exceeded',
        quota: tenant.weeklyQuota,
        used: tenant.weeklyUsage,
        requested: maxResults,
      });
      return;
    }

    // Resolve templateId: explicit → default for tenant → null
    let resolvedTemplateId: string | null = null;
    if (rawTemplateId) {
      const tmpl = await prisma.emailTemplate.findFirst({
        where: { id: rawTemplateId, tenantId },
        select: { id: true },
      });
      resolvedTemplateId = tmpl?.id ?? null;
    } else {
      const defaultTmpl = await prisma.emailTemplate.findFirst({
        where: { tenantId, isDefault: true },
        select: { id: true },
      });
      resolvedTemplateId = defaultTmpl?.id ?? null;
    }

    const queue = await getQueue();
    const keywordsTrimmed = keywords?.trim() ?? '';

    if (nationwide) {
      const displayLocation = nationwideDisplayName();
      const displayName = `${persona.trim()} – ${displayLocation}`;
      // Batch-level key is "цяла българия" so this row is never reused as a
      // single-oblast cache hit. Each region job still builds its own oblast key.
      const discoveryKey = buildDiscoveryKey(persona.trim(), 'цяла българия', keywordsTrimmed);

      const regionStatus: Record<string, RegionRunStatus> = {};
      for (const o of BULGARIAN_OBLASTS) {
        regionStatus[o.id] = 'pending';
      }

      const searchQuery: NationwideSearchQuery = {
        persona: persona.trim(),
        location: displayLocation,
        keywords: keywordsTrimmed,
        maxResults,
        emailLanguage,
        includeAiEmail,
        searchSocialNetworks,
        nationwide: true,
        budgetRemaining: maxResults,
        regionsTotal: BULGARIAN_OBLASTS.length,
        regionsFinished: 0,
        regionStatus,
        regionErrors: {},
      };

      const batch = await prisma.crawlBatch.create({
        data: {
          tenantId,
          fileName: displayName,
          sourceType: 'PERSONA_SEARCH',
          searchQuery: searchQuery as object,
          discoveryKey,
          status: 'PROCESSING',
          totalCompanies: 0,
          ...(resolvedTemplateId ? { templateId: resolvedTemplateId } : {}),
        },
      });

      for (const oblast of BULGARIAN_OBLASTS) {
        await enqueueDiscoverJob(
          {
            batchId: batch.id,
            tenantId,
            persona: persona.trim(),
            location: oblast.location,
            keywords: keywordsTrimmed || undefined,
            // Per-job maxResults is a soft hint; the worker reclaims a fair share
            // from budgetRemaining under a row lock before discovery runs.
            maxResults,
            forceRecrawl: Boolean(force_recrawl),
            templateId: resolvedTemplateId ?? undefined,
            emailLanguage,
            includeAiEmail,
            searchSocialNetworks,
            regionId: oblast.id,
            nationwide: true,
          },
          queue,
        );
      }

      res.status(201).json({ batchId: batch.id, message: 'Nationwide search started' });
      return;
    }

    // ── Single oblast ─────────────────────────────────────────────────────────
    const oblast = findOblastByLocation(locationRaw)!;
    const displayName = `${persona.trim()} – ${oblast.labelBg}`;
    const discoveryKey = buildDiscoveryKey(persona.trim(), oblast.location, keywordsTrimmed);

    const batch = await prisma.crawlBatch.create({
      data: {
        tenantId,
        fileName: displayName,
        sourceType: 'PERSONA_SEARCH',
        searchQuery: {
          persona: persona.trim(),
          location: oblast.location,
          keywords: keywordsTrimmed,
          maxResults,
          emailLanguage,
          includeAiEmail,
          searchSocialNetworks,
        },
        discoveryKey,
        status: 'PROCESSING',
        totalCompanies: 0,
        ...(resolvedTemplateId ? { templateId: resolvedTemplateId } : {}),
      },
    });

    await enqueueDiscoverJob(
      {
        batchId: batch.id,
        tenantId,
        persona: persona.trim(),
        location: oblast.location,
        keywords: keywordsTrimmed || undefined,
        maxResults,
        forceRecrawl: Boolean(force_recrawl),
        templateId: resolvedTemplateId ?? undefined,
        emailLanguage,
        includeAiEmail,
        searchSocialNetworks,
      },
      queue,
    );

    res.status(201).json({ batchId: batch.id, message: 'Search started' });
  } catch (err) {
    console.error('[persona/create]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
