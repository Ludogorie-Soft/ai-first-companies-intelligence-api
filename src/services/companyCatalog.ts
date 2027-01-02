import ExcelJS from 'exceljs';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { StorageService } from './storage';
import {
  BULGARIAN_OBLASTS,
  NATIONWIDE_LOCATION,
  findOblastById,
  findOblastByLocation,
  type OblastOption,
} from './discovery/oblasts';
import { OBLAST_SEATS, transliterate } from './discovery/locationMatch';

export const CATALOG_PAGE_SIZE = 50;

export type CatalogSource = 'yellow_pages' | 'other';
export type CatalogSortBy = 'name' | 'website' | 'source' | 'fetchedAt' | 'keywords' | 'hasEmail' | 'hasSocial';
export type CatalogSortOrder = 'asc' | 'desc';

const CATALOG_SORT_COLUMNS: Record<CatalogSortBy, Prisma.Sql> = {
  name: Prisma.sql`e."displayName"`,
  website: Prisma.sql`e.domain`,
  source: Prisma.sql`e.source`,
  fetchedAt: Prisma.sql`e."fetchedAt"`,
  keywords: Prisma.sql`e.keywords`,
  hasEmail: Prisma.sql`e."hasEmail"`,
  hasSocial: Prisma.sql`e."hasSocial"`,
};

export interface CatalogFilters {
  keywords?: string;
  q?: string;
  hasEmail?: boolean;
  hasWebsite?: boolean;
  dateFrom?: Date;
  dateTo?: Date;
  region?: string;
  page: number;
  sortBy: CatalogSortBy;
  sortOrder: CatalogSortOrder;
}

export interface CatalogCompany {
  id: string;
  domain: string;
  name: string;
  website: string;
  source: CatalogSource;
  fetchedAt: string;
  keywords: string;
  hasEmail: boolean;
  hasWebsite: boolean;
  hasSocial: boolean;
  emails: string[];
  socialNetworks: string[];
  location: string;
}

export interface CatalogStats {
  total: number;
  yellowPages: number;
  other: number;
  withEmail: number;
  withWebsite: number;
  withSocial: number;
}

export interface CatalogListResult {
  data: CatalogCompany[];
  pagination: { page: number; limit: number; total: number; pages: number };
  stats: CatalogStats;
}

interface CatalogRow {
  id: string;
  domain: string;
  baseUrl: string;
  displayName: string | null;
  fetchedAt: Date;
  emails: unknown;
  socialLinks: unknown;
  location: string | null;
  extractedEmail: string | null;
  hasEmail: boolean;
  hasWebsite: boolean;
  hasSocial: boolean;
  source: CatalogSource;
  keywords: string | null;
}

const EXPORT_COLUMNS: Array<{ header: string; key: keyof CatalogExportRow; width: number }> = [
  { header: 'Name',            key: 'name',           width: 30 },
  { header: 'Domain',          key: 'domain',         width: 28 },
  { header: 'Website',         key: 'website',        width: 35 },
  { header: 'Source',          key: 'source',         width: 16 },
  { header: 'Date fetched',    key: 'fetchedAt',      width: 22 },
  { header: 'Keywords',        key: 'keywords',       width: 35 },
  { header: 'Has email',       key: 'hasEmail',       width: 12 },
  { header: 'Emails',          key: 'emails',         width: 40 },
  { header: 'Has website',     key: 'hasWebsite',     width: 14 },
  { header: 'Has social',      key: 'hasSocial',      width: 12 },
  { header: 'Social networks', key: 'socialNetworks', width: 40 },
  { header: 'Location',        key: 'location',       width: 28 },
];

interface CatalogExportRow {
  name: string;
  domain: string;
  website: string;
  source: string;
  fetchedAt: string;
  keywords: string;
  hasEmail: string;
  emails: string;
  hasWebsite: string;
  hasSocial: string;
  socialNetworks: string;
  location: string;
}

export function isYellowPagesUrl(value: string | null | undefined): boolean {
  return Boolean(value && value.toLowerCase().includes('goldenpages.bg'));
}

export function parseCatalogFilters(query: Record<string, unknown>): CatalogFilters | { error: string } {
  const pageRaw = query.page === undefined || query.page === '' ? '1' : String(query.page);
  const page = parseInt(pageRaw, 10);
  if (!Number.isInteger(page) || page < 1) {
    return { error: 'page must be a positive integer' };
  }

  const keywords = optionalTrimmed(query.keywords);
  const q = optionalTrimmed(query.q);

  const hasEmail = parseOptionalBoolean(query.hasEmail);
  if (hasEmail === 'invalid') return { error: 'hasEmail must be true or false' };
  const hasWebsite = parseOptionalBoolean(query.hasWebsite);
  if (hasWebsite === 'invalid') return { error: 'hasWebsite must be true or false' };

  const dateFrom = parseOptionalDate(query.dateFrom, false);
  if (dateFrom === 'invalid') return { error: 'dateFrom must be YYYY-MM-DD' };
  const dateTo = parseOptionalDate(query.dateTo, true);
  if (dateTo === 'invalid') return { error: 'dateTo must be YYYY-MM-DD' };
  if (dateFrom && dateTo && dateFrom > dateTo) {
    return { error: 'dateFrom must be on or before dateTo' };
  }

  const sortBy = parseSortBy(query.sortBy);
  if (sortBy === 'invalid') {
    return { error: 'sortBy must be name, website, source, fetchedAt, keywords, hasEmail, or hasSocial' };
  }
  const sortOrder = parseSortOrder(query.sortOrder);
  if (sortOrder === 'invalid') return { error: 'sortOrder must be asc or desc' };

  const region = parseRegion(query.region);
  if (region === 'invalid') return { error: 'region must be all or a Bulgarian oblast' };

  return {
    page,
    keywords: keywords || undefined,
    q: q || undefined,
    hasEmail: hasEmail === true ? true : undefined,
    hasWebsite: hasWebsite === true ? true : undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    region: region || undefined,
    sortBy,
    sortOrder,
  };
}

function parseRegion(value: unknown): string | undefined | 'invalid' {
  if (value === undefined || value === null || value === '') return undefined;
  const raw = String(value).trim();
  if (!raw) return undefined;
  const lowered = raw.toLowerCase();
  if (lowered === NATIONWIDE_LOCATION || lowered === 'цяла българия' || lowered === 'whole bulgaria') {
    return undefined;
  }
  const oblast = findOblastById(lowered)
    ?? findOblastByLocation(raw)
    ?? BULGARIAN_OBLASTS.find((item) =>
      item.labelBg.toLowerCase() === lowered
      || item.labelEn.toLowerCase() === lowered
      || item.location.toLowerCase() === lowered
    );
  return oblast ? oblast.id : 'invalid';
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function regionMatchTerms(oblast: OblastOption): string[] {
  const seats = OBLAST_SEATS[oblast.id] ?? [];
  const terms = new Set<string>();
  const add = (value: string) => {
    const trimmed = value.trim().toLowerCase();
    if (!trimmed) return;
    terms.add(trimmed);
    const latin = transliterate(trimmed);
    if (latin) terms.add(latin);
    for (const variant of [trimmed, latin]) {
      if (!variant.includes(' ')) continue;
      terms.add(variant.replace(/\s+/g, '-'));
      terms.add(variant.replace(/\s+/g, '+'));
      terms.add(variant.replace(/\s+/g, '_'));
    }
    if (latin.includes('ya') || latin.includes('yu')) {
      const ia = latin.replace(/ya/g, 'ia').replace(/yu/g, 'iu');
      terms.add(ia);
      if (ia.includes(' ')) {
        terms.add(ia.replace(/\s+/g, '-'));
        terms.add(ia.replace(/\s+/g, '+'));
      }
    }
  };

  add(oblast.id);
  add(oblast.labelBg);
  add(oblast.labelEn);
  add(oblast.location);
  for (const seat of seats) add(seat);
  if (oblast.id === 'софия') {
    add('софия-град');
    add('софия град');
    add('sofia-grad');
    add('sofia');
  }
  if (oblast.id === 'софия област') {
    add('софийска');
    add('софийска област');
    add('софия-област');
    add('sofia province');
    add('sofia-oblast');
  }
  return [...terms].sort((a, b) => b.length - a.length);
}

function regionWhere(regionId: string): Prisma.Sql {
  const oblast = findOblastById(regionId);
  if (!oblast) return Prisma.sql`FALSE`;
  const pattern = `(^|[^[:alnum:]а-яА-Я])(${regionMatchTerms(oblast).map(escapeRegex).join('|')})([^[:alnum:]а-яА-Я]|$)`;
  const matches = Prisma.sql`(
    COALESCE(e.location, '') ~* ${pattern}
    OR COALESCE(e."searchLocations", '') ~* ${pattern}
    OR COALESCE(e."sourceUrls", '') ~* ${pattern}
  )`;
  if (regionId !== 'софия') return matches;

  const provincePattern = '(софийска|софия[[:space:]-]*област|sofia[[:space:]-]*(province|oblast))';
  return Prisma.sql`(
    ${matches}
    AND NOT (
      COALESCE(e.location, '') ~* ${provincePattern}
      OR COALESCE(e."searchLocations", '') ~* ${provincePattern}
      OR COALESCE(e."sourceUrls", '') ~* ${provincePattern}
    )
  )`;
}

function parseSortBy(value: unknown): CatalogSortBy | 'invalid' {
  if (value === undefined || value === null || value === '') return 'fetchedAt';
  const raw = String(value);
  if (raw in CATALOG_SORT_COLUMNS) return raw as CatalogSortBy;
  return 'invalid';
}

function parseSortOrder(value: unknown): CatalogSortOrder | 'invalid' {
  if (value === undefined || value === null || value === '') return 'desc';
  const raw = String(value).toLowerCase();
  if (raw === 'asc' || raw === 'desc') return raw;
  return 'invalid';
}

function catalogOrderBy(filters: CatalogFilters): Prisma.Sql {
  const column = CATALOG_SORT_COLUMNS[filters.sortBy];
  const direction = filters.sortOrder === 'asc' ? Prisma.sql`ASC` : Prisma.sql`DESC`;
  return Prisma.sql`${column} ${direction} NULLS LAST, e.id ASC`;
}

function optionalTrimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parseOptionalBoolean(value: unknown): boolean | undefined | 'invalid' {
  if (value === undefined || value === null || value === '') return undefined;
  const raw = String(value).toLowerCase();
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return 'invalid';
}

function parseOptionalDate(value: unknown, endOfDay: boolean): Date | undefined | 'invalid' {
  if (value === undefined || value === null || value === '') return undefined;
  const raw = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return 'invalid';
  const date = endOfDay
    ? new Date(`${raw}T23:59:59.999Z`)
    : new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return 'invalid';
  return date;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item).trim()).filter(Boolean);
}

function socialNetworksFrom(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>)
    .filter(([, url]) => typeof url === 'string' && url.trim())
    .map(([network]) => network);
}

function websiteFor(domain: string, baseUrl: string, hasWebsite: boolean): string {
  if (!hasWebsite) return '';
  if (baseUrl) return baseUrl;
  return domain ? `https://${domain}` : '';
}

function toCatalogCompany(row: CatalogRow): CatalogCompany {
  const emails = asStringArray(row.emails);
  if (row.extractedEmail && !emails.includes(row.extractedEmail)) {
    emails.push(row.extractedEmail);
  }
  return {
    id: row.id,
    domain: row.hasWebsite ? row.domain : '',
    name: row.displayName || '',
    website: websiteFor(row.domain, row.baseUrl, row.hasWebsite),
    source: row.source === 'yellow_pages' ? 'yellow_pages' : 'other',
    fetchedAt: row.fetchedAt.toISOString(),
    keywords: row.keywords || '',
    hasEmail: Boolean(row.hasEmail),
    hasWebsite: Boolean(row.hasWebsite),
    hasSocial: Boolean(row.hasSocial),
    emails,
    socialNetworks: socialNetworksFrom(row.socialLinks),
    location: row.location || '',
  };
}

function catalogCte(tenantId: string): Prisma.Sql {
  return Prisma.sql`
    WITH tenant_links AS (
      SELECT tc."companyId", tc."sourceBatchId", tc."createdAt"
      FROM "TenantCompany" tc
      WHERE tc."tenantId" = ${tenantId}
        AND tc.excluded = false
    ),
    fetched AS (
      SELECT
        tl."companyId" AS id,
        MAX(tl."createdAt") AS "fetchedAt"
      FROM tenant_links tl
      GROUP BY tl."companyId"
    ),
    company_terms AS (
      SELECT
        tl."companyId",
        string_agg(DISTINCT kw, ', ') AS keywords
      FROM tenant_links tl
      INNER JOIN "CrawlBatch" b ON b.id = tl."sourceBatchId"
      CROSS JOIN LATERAL (
        SELECT NULLIF(btrim(b."searchQuery"->>'keywords'), '') AS kw
        UNION
        SELECT NULLIF(btrim(b."searchQuery"->>'persona'), '')
      ) terms
      WHERE kw IS NOT NULL
      GROUP BY tl."companyId"
    ),
    company_candidates AS (
      SELECT
        tl."companyId",
        MAX(dc."extractedEmail") FILTER (
          WHERE dc."extractedEmail" IS NOT NULL AND dc."extractedEmail" <> ''
        ) AS "extractedEmail",
        BOOL_OR(
          COALESCE(dc."extractedFrom", '') ILIKE '%goldenpages.bg%'
          OR COALESCE(dc.url, '') ILIKE '%goldenpages.bg%'
        ) AS "yellowPages"
      FROM tenant_links tl
      INNER JOIN "Company" c ON c.id = tl."companyId"
      INNER JOIN "DiscoveryCandidate" dc
        ON dc."batchId" = tl."sourceBatchId"
       AND dc.domain = c.domain
      GROUP BY tl."companyId"
    ),
    company_search_locations AS (
      SELECT
        tl."companyId",
        string_agg(DISTINCT NULLIF(btrim(b."searchQuery"->>'location'), ''), ' | ') AS "searchLocations"
      FROM tenant_links tl
      INNER JOIN "CrawlBatch" b ON b.id = tl."sourceBatchId"
      GROUP BY tl."companyId"
    ),
    company_source_urls AS (
      SELECT
        tl."companyId",
        string_agg(DISTINCT concat_ws(' ', dc.url, dc."extractedFrom"), ' | ') AS "sourceUrls"
      FROM tenant_links tl
      INNER JOIN "Company" c ON c.id = tl."companyId"
      INNER JOIN "DiscoveryCandidate" dc
        ON dc."batchId" = tl."sourceBatchId"
       AND dc.domain = c.domain
      GROUP BY tl."companyId"
    ),
    enriched AS (
      SELECT
        c.id,
        c.domain,
        c."baseUrl",
        COALESCE(NULLIF(p.name, ''), NULLIF(c.name, ''), '') AS "displayName",
        f."fetchedAt",
        p.emails,
        p."socialLinks",
        p.location,
        cc."extractedEmail",
        (
          CASE
            WHEN jsonb_typeof(COALESCE(p.emails, '[]'::jsonb)) = 'array'
            THEN jsonb_array_length(COALESCE(p.emails, '[]'::jsonb)) > 0
            ELSE false
          END
          OR cc."extractedEmail" IS NOT NULL
        ) AS "hasEmail",
        (c.domain NOT LIKE '%.local') AS "hasWebsite",
        (
          CASE
            WHEN p."socialLinks" IS NOT NULL AND jsonb_typeof(p."socialLinks") = 'object'
            THEN EXISTS (
              SELECT 1
              FROM jsonb_each_text(p."socialLinks") kv
              WHERE kv.value IS NOT NULL AND btrim(kv.value) <> ''
            )
            ELSE false
          END
        ) AS "hasSocial",
        CASE WHEN COALESCE(cc."yellowPages", false) THEN 'yellow_pages' ELSE 'other' END AS source,
        ct.keywords,
        sl."searchLocations",
        su."sourceUrls"
      FROM fetched f
      INNER JOIN "Company" c ON c.id = f.id
      LEFT JOIN "CompanyProfile" p ON p."companyId" = c.id
      LEFT JOIN company_terms ct ON ct."companyId" = c.id
      LEFT JOIN company_candidates cc ON cc."companyId" = c.id
      LEFT JOIN company_search_locations sl ON sl."companyId" = c.id
      LEFT JOIN company_source_urls su ON su."companyId" = c.id
    ),
    contact_candidates AS (
      SELECT
        dc.id,
        dc.domain,
        dc."orgName",
        dc.title,
        dc."createdAt",
        dc."extractedEmail",
        dc."extractedAddress",
        dc.url,
        dc."extractedFrom",
        dc."batchId"
      FROM "DiscoveryCandidate" dc
      INNER JOIN "CrawlBatch" b ON b.id = dc."batchId"
      WHERE b."tenantId" = ${tenantId}
        AND dc.status = 'KEPT'
        AND dc.domain LIKE '%.local'
    ),
    contact_latest AS (
      SELECT DISTINCT ON (cc.domain)
        cc.id,
        cc.domain,
        cc."orgName",
        cc.title,
        cc."createdAt",
        cc."extractedEmail",
        cc."extractedAddress",
        cc.url,
        cc."extractedFrom"
      FROM contact_candidates cc
      ORDER BY cc.domain, cc."createdAt" DESC
    ),
    contact_terms AS (
      SELECT
        cc.domain,
        string_agg(DISTINCT kw, ', ') AS keywords
      FROM contact_candidates cc
      INNER JOIN "CrawlBatch" b ON b.id = cc."batchId"
      CROSS JOIN LATERAL (
        SELECT NULLIF(btrim(b."searchQuery"->>'keywords'), '') AS kw
        UNION
        SELECT NULLIF(btrim(b."searchQuery"->>'persona'), '')
      ) terms
      WHERE kw IS NOT NULL
      GROUP BY cc.domain
    ),
    contact_search_locations AS (
      SELECT
        cc.domain,
        string_agg(DISTINCT NULLIF(btrim(b."searchQuery"->>'location'), ''), ' | ') AS "searchLocations"
      FROM contact_candidates cc
      INNER JOIN "CrawlBatch" b ON b.id = cc."batchId"
      GROUP BY cc.domain
    ),
    contact_only AS (
      SELECT
        cl.id,
        cl.domain,
        '' AS "baseUrl",
        COALESCE(NULLIF(cl."orgName", ''), NULLIF(cl.title, ''), '') AS "displayName",
        cl."createdAt" AS "fetchedAt",
        CASE
          WHEN cl."extractedEmail" IS NOT NULL AND cl."extractedEmail" <> ''
          THEN jsonb_build_array(cl."extractedEmail")
          ELSE '[]'::jsonb
        END AS emails,
        '{}'::jsonb AS "socialLinks",
        cl."extractedAddress" AS location,
        cl."extractedEmail",
        (cl."extractedEmail" IS NOT NULL AND cl."extractedEmail" <> '') AS "hasEmail",
        false AS "hasWebsite",
        false AS "hasSocial",
        CASE WHEN (
          COALESCE(cl."extractedFrom", '') ILIKE '%goldenpages.bg%'
          OR COALESCE(cl.url, '') ILIKE '%goldenpages.bg%'
        ) THEN 'yellow_pages' ELSE 'other' END AS source,
        ct.keywords,
        csl."searchLocations",
        concat_ws(' ', cl.url, cl."extractedFrom") AS "sourceUrls"
      FROM contact_latest cl
      LEFT JOIN contact_terms ct ON ct.domain = cl.domain
      LEFT JOIN contact_search_locations csl ON csl.domain = cl.domain
    ),
    catalog AS (
      SELECT * FROM enriched
      UNION ALL
      SELECT * FROM contact_only
    )
  `;
}

function catalogWhere(filters: CatalogFilters): Prisma.Sql {
  const parts: Prisma.Sql[] = [];

  if (filters.q) {
    const like = `%${filters.q}%`;
    parts.push(Prisma.sql`(
      e."displayName" ILIKE ${like}
      OR e.domain ILIKE ${like}
      OR COALESCE(e."baseUrl", '') ILIKE ${like}
    )`);
  }

  if (filters.keywords) {
    const like = `%${filters.keywords}%`;
    parts.push(Prisma.sql`COALESCE(e.keywords, '') ILIKE ${like}`);
  }

  if (filters.hasEmail) parts.push(Prisma.sql`e."hasEmail" = true`);
  if (filters.hasWebsite) parts.push(Prisma.sql`e."hasWebsite" = true`);
  if (filters.dateFrom) parts.push(Prisma.sql`e."fetchedAt" >= ${filters.dateFrom}`);
  if (filters.dateTo) parts.push(Prisma.sql`e."fetchedAt" <= ${filters.dateTo}`);
  if (filters.region) parts.push(regionWhere(filters.region));

  if (parts.length === 0) return Prisma.sql`TRUE`;
  return Prisma.join(parts, ' AND ');
}

const EMPTY_STATS: CatalogStats = {
  total: 0,
  yellowPages: 0,
  other: 0,
  withEmail: 0,
  withWebsite: 0,
  withSocial: 0,
};

async function queryCatalogRows(
  tenantId: string,
  filters: CatalogFilters,
  paginate: boolean,
): Promise<CatalogRow[]> {
  const offset = (filters.page - 1) * CATALOG_PAGE_SIZE;
  const limitSql = paginate
    ? Prisma.sql`LIMIT ${CATALOG_PAGE_SIZE} OFFSET ${offset}`
    : Prisma.empty;

  return prisma.$queryRaw<CatalogRow[]>`
    ${catalogCte(tenantId)}
    SELECT *
    FROM catalog e
    WHERE ${catalogWhere(filters)}
    ORDER BY ${catalogOrderBy(filters)}
    ${limitSql}
  `;
}

async function queryCatalogStats(tenantId: string, filters: CatalogFilters): Promise<CatalogStats> {
  const rows = await prisma.$queryRaw<Array<CatalogStats>>`
    ${catalogCte(tenantId)}
    SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE e.source = 'yellow_pages')::int AS "yellowPages",
      COUNT(*) FILTER (WHERE e.source = 'other')::int AS other,
      COUNT(*) FILTER (WHERE e."hasEmail")::int AS "withEmail",
      COUNT(*) FILTER (WHERE e."hasWebsite")::int AS "withWebsite",
      COUNT(*) FILTER (WHERE e."hasSocial")::int AS "withSocial"
    FROM catalog e
    WHERE ${catalogWhere(filters)}
  `;

  return rows[0] ?? EMPTY_STATS;
}

function toExportRow(company: CatalogCompany): CatalogExportRow {
  return {
    name: company.name,
    domain: company.domain,
    website: company.website,
    source: company.source === 'yellow_pages' ? 'Yellow pages' : 'Other',
    fetchedAt: company.fetchedAt,
    keywords: company.keywords,
    hasEmail: company.hasEmail ? 'Yes' : 'No',
    emails: company.emails.join(', '),
    hasWebsite: company.hasWebsite ? 'Yes' : 'No',
    hasSocial: company.hasSocial ? 'Yes' : 'No',
    socialNetworks: company.socialNetworks.join(', '),
    location: company.location,
  };
}

function writeCsv(rows: CatalogExportRow[]): string {
  const escape = (v: string) => {
    if (v.includes(',') || v.includes('"') || v.includes('\n')) {
      return `"${v.replace(/"/g, '""')}"`;
    }
    return v;
  };

  return [
    EXPORT_COLUMNS.map((c) => c.header).join(','),
    ...rows.map((r) => EXPORT_COLUMNS.map((c) => escape(String(r[c.key] ?? ''))).join(',')),
  ].join('\n');
}

export const CompanyCatalogService = {
  async list(tenantId: string, filters: CatalogFilters): Promise<CatalogListResult> {
    const [rows, stats] = await Promise.all([
      queryCatalogRows(tenantId, filters, true),
      queryCatalogStats(tenantId, filters),
    ]);

    const total = stats.total;
    return {
      data: rows.map(toCatalogCompany),
      pagination: {
        page: filters.page,
        limit: CATALOG_PAGE_SIZE,
        total,
        pages: Math.max(1, Math.ceil(total / CATALOG_PAGE_SIZE)),
      },
      stats,
    };
  },

  async export(
    tenantId: string,
    filters: CatalogFilters,
    format: 'csv' | 'xlsx',
  ): Promise<{ path: string; filename: string }> {
    const rows = (await queryCatalogRows(tenantId, { ...filters, page: 1 }, false)).map(toCatalogCompany);
    const exportRows = rows.map(toExportRow);
    const filename = `companies-${Date.now()}.${format}`;
    const subdir = `exports/${tenantId}`;

    if (format === 'xlsx') {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Companies');
      sheet.columns = EXPORT_COLUMNS;
      sheet.addRows(exportRows);
      const buffer = await workbook.xlsx.writeBuffer();
      return {
        path: StorageService.save(subdir, filename, Buffer.from(buffer)),
        filename,
      };
    }

    return {
      path: StorageService.save(subdir, filename, writeCsv(exportRows)),
      filename,
    };
  },
};
