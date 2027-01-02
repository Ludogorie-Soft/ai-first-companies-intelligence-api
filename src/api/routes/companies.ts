import { Router, Request, Response } from 'express';
import { prisma } from '../../lib/prisma';
import { requireAuth } from '../../middleware/auth';
import { StorageService } from '../../services/storage';
import { CompanyCatalogService, parseCatalogFilters } from '../../services/companyCatalog';

const router = Router();

function catalogQuery(req: Request): Record<string, unknown> {
  return {
    page: req.query.page,
    keywords: req.query.keywords,
    q: req.query.q,
    hasEmail: req.query.hasEmail,
    hasWebsite: req.query.hasWebsite,
    dateFrom: req.query.dateFrom,
    dateTo: req.query.dateTo,
    region: req.query.region,
    status: req.query.status,
    sortBy: req.query.sortBy,
    sortOrder: req.query.sortOrder,
  };
}

/**
 * @openapi
 * /api/companies:
 *   get:
 *     summary: List all companies fetched for the authenticated tenant
 *     tags: [Companies]
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: keywords
 *         schema: { type: string }
 *       - in: query
 *         name: q
 *         schema: { type: string }
 *       - in: query
 *         name: hasEmail
 *         schema: { type: boolean }
 *       - in: query
 *         name: hasWebsite
 *         schema: { type: boolean }
 *       - in: query
 *         name: dateFrom
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: dateTo
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: region
 *         schema: { type: string, default: all }
 *       - in: query
 *         name: status
 *         schema: { type: string, default: approved }
 *       - in: query
 *         name: sortBy
 *         schema: { type: string, enum: [name, website, source, fetchedAt, keywords, hasEmail, hasSocial] }
 *       - in: query
 *         name: sortOrder
 *         schema: { type: string, enum: [asc, desc], default: desc }
 *     responses:
 *       200:
 *         description: Paginated companies with statistics
 */
router.get('/', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const parsed = parseCatalogFilters(catalogQuery(req));
  if ('error' in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }

  try {
    const result = await CompanyCatalogService.list(req.user.tenantId, parsed);
    res.json(result);
  } catch (err) {
    console.error('[companies/list]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /api/companies/export:
 *   get:
 *     summary: Export filtered companies as CSV or Excel
 *     tags: [Companies]
 *     parameters:
 *       - in: query
 *         name: format
 *         schema: { type: string, enum: [csv, xlsx], default: csv }
 *     responses:
 *       200:
 *         description: File download
 */
router.get('/export', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const format = String(req.query.format || 'csv');
  if (format !== 'csv' && format !== 'xlsx') {
    res.status(400).json({ error: 'format must be csv or xlsx' });
    return;
  }

  const parsed = parseCatalogFilters({ ...catalogQuery(req), page: 1 });
  if ('error' in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }

  try {
    const exported = await CompanyCatalogService.export(req.user.tenantId, parsed, format);
    const mime = format === 'xlsx'
      ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      : 'text/csv';
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
    res.send(StorageService.read(exported.path));
  } catch (err) {
    console.error('[companies/export]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

function catalogItemId(req: Request): string {
  return String(req.params.id || '');
}

/**
 * @openapi
 * /api/companies/item/{id}:
 *   get:
 *     summary: Get full catalog details for one company
 *     tags: [Companies]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Company details
 *       404:
 *         description: Company not found
 */
router.get('/item/:id', requireAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const details = await CompanyCatalogService.getDetails(req.user.tenantId, catalogItemId(req));
    if (!details) {
      res.status(404).json({ error: 'Company not found' });
      return;
    }
    res.json(details);
  } catch (err) {
    console.error('[companies/item]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /api/companies/item/{id}/verify:
 *   post:
 *     summary: Mark a catalog company as verified
 *     tags: [Companies]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Updated company details
 *       404:
 *         description: Company not found
 */
router.post('/item/:id/verify', requireAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const details = await CompanyCatalogService.verify(req.user.tenantId, catalogItemId(req));
    if (!details) {
      res.status(404).json({ error: 'Company not found' });
      return;
    }
    res.json(details);
  } catch (err) {
    console.error('[companies/verify]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /api/companies/item/{id}:
 *   delete:
 *     summary: Remove a company from the catalog list
 *     tags: [Companies]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Company removed
 *       404:
 *         description: Company not found
 */
router.delete('/item/:id', requireAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const removed = await CompanyCatalogService.remove(req.user.tenantId, catalogItemId(req));
    if (!removed) {
      res.status(404).json({ error: 'Company not found' });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[companies/remove]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /api/companies/{domain}:
 *   get:
 *     summary: Get a company and its extracted profile by domain
 *     tags: [Companies]
 *     parameters:
 *       - in: path
 *         name: domain
 *         required: true
 *         schema:
 *           type: string
 *         example: google.com
 *     responses:
 *       200:
 *         description: Company with profile
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Company'
 *       404:
 *         description: Company not found
 */
// GET /companies/:domain
router.get('/:domain', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const tenantId = req.user.tenantId;
  // URL-decode in case domain comes encoded
  const domain = decodeURIComponent(String(req.params.domain)).toLowerCase();

  try {
    const company = await prisma.company.findFirst({
      where: {
        domain,
        tenantCompanies: { some: { tenantId } },
      },
      include: { profile: true },
    });

    if (!company) {
      res.status(404).json({ error: 'Company not found' });
      return;
    }

    res.json(company);
  } catch (err) {
    console.error('[companies/:domain]', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
