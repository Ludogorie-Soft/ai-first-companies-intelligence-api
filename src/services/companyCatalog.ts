import ExcelJS from 'exceljs';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { refreshBatchProgress } from '../lib/batchProgress';
import { StorageService } from './storage';
import { isContactOnlyDomain } from '../worker/extractedDomain';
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
export type CatalogStatus = 'approved' | 'review' | 'rejected';
export type CatalogSortBy = 'name' | 'website' | 'source' | 'fetchedAt' | 'keywords' | 'hasEmail' | 'hasSocial';
export type CatalogSortOrder = 'asc' | 'desc';

const CATALOG_STATUSES: CatalogStatus[] = ['approved', 'review', 'rejected'];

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
  statuses: CatalogStatus[];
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
  verified: boolean;
  status: CatalogStatus;
}

export interface CatalogTeamMember {
  name?: string;
  position?: string;
  email?: string;
  linkedin?: string;
}

export interface CatalogSearchHit {
  batchId: string;
  persona: string;
  keywords: string;
  location: string;
  fetchedAt: string;
}

export interface CatalogCompanyDetails extends CatalogCompany {
  kind: 'company' | 'contact';
  phones: string[];
  socialLinks: Record<string, string>;
  description: string;
  industry: string;
  services: string[];
  representedBrands: string[];
  targetCustomers: string;
  team: CatalogTeamMember[];
  history: string;
  crawlStatus: string;
  crawlNote: string;
  lastCrawledAt: string;
  snippet: string;
  sourceUrls: string[];
  searches: CatalogSearchHit[];
  completionScore: number;
  emailSubject: string;
  fullMessage: string;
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
  verified: boolean;
  status: CatalogStatus;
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

  const statuses = parseStatuses(query.status ?? query.statuses);
  if (statuses === 'invalid') {
    return { error: 'status must be approved, review, or rejected' };
  }

  return {
    page,
    keywords: keywords || undefined,
    q: q || undefined,
    hasEmail: hasEmail === true ? true : undefined,
    hasWebsite: hasWebsite === true ? true : undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    region: region || undefined,
    statuses,
    sortBy,
    sortOrder,
  };
}

function parseStatuses(value: unknown): CatalogStatus[] | 'invalid' {
  if (value === undefined || value === null || value === '') return ['approved'];
  const raw = Array.isArray(value) ? value : String(value).split(',');
  const statuses: CatalogStatus[] = [];
  for (const item of raw) {
    const status = String(item).trim().toLowerCase();
    if (!status) continue;
    if (!CATALOG_STATUSES.includes(status as CatalogStatus)) return 'invalid';
    if (!statuses.includes(status as CatalogStatus)) statuses.push(status as CatalogStatus);
  }
  return statuses.length > 0 ? statuses : ['approved'];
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
    verified: Boolean(row.verified),
    status: row.status === 'review' || row.status === 'rejected' ? row.status : 'approved',
  };
}

function catalogCte(tenantId: string): Prisma.Sql {
  return Prisma.sql`
    WITH tenant_links AS (
      SELECT tc."companyId", tc."sourceBatchId", tc."createdAt", tc.verified
      FROM "TenantCompany" tc
      WHERE tc."tenantId" = ${tenantId}
        AND tc.excluded = false
    ),
    fetched AS (
      SELECT
        tl."companyId" AS id,
        MAX(tl."createdAt") AS "fetchedAt",
        BOOL_OR(tl.verified) AS verified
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
        su."sourceUrls",
        COALESCE(f.verified, false) AS verified,
        'approved'::text AS status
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
        dc."batchId",
        dc.verified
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
        cc."extractedFrom",
        cc.verified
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
        concat_ws(' ', cl.url, cl."extractedFrom") AS "sourceUrls",
        COALESCE(cl.verified, false) AS verified,
        'approved'::text AS status
      FROM contact_latest cl
      LEFT JOIN contact_terms ct ON ct.domain = cl.domain
      LEFT JOIN contact_search_locations csl ON csl.domain = cl.domain
    ),
    approved_domains AS (
      SELECT c.domain
      FROM fetched f
      INNER JOIN "Company" c ON c.id = f.id
      UNION
      SELECT domain FROM contact_only
    ),
    pending_candidates AS (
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
        dc."batchId",
        dc.verified,
        CASE WHEN dc.status = 'REVIEW' THEN 'review' ELSE 'rejected' END AS status
      FROM "DiscoveryCandidate" dc
      INNER JOIN "CrawlBatch" b ON b.id = dc."batchId"
      WHERE b."tenantId" = ${tenantId}
        AND dc.status IN ('REVIEW', 'FILTERED', 'EXCLUDED', 'BLOCKED')
        AND dc.domain NOT IN (SELECT domain FROM approved_domains)
    ),
    pending_latest AS (
      SELECT DISTINCT ON (pc.domain)
        pc.id,
        pc.domain,
        pc."orgName",
        pc.title,
        pc."createdAt",
        pc."extractedEmail",
        pc."extractedAddress",
        pc.url,
        pc."extractedFrom",
        pc.verified,
        pc.status
      FROM pending_candidates pc
      ORDER BY pc.domain, CASE WHEN pc.status = 'review' THEN 0 ELSE 1 END, pc."createdAt" DESC
    ),
    pending_terms AS (
      SELECT
        pc.domain,
        string_agg(DISTINCT kw, ', ') AS keywords
      FROM pending_candidates pc
      INNER JOIN "CrawlBatch" b ON b.id = pc."batchId"
      CROSS JOIN LATERAL (
        SELECT NULLIF(btrim(b."searchQuery"->>'keywords'), '') AS kw
        UNION
        SELECT NULLIF(btrim(b."searchQuery"->>'persona'), '')
      ) terms
      WHERE kw IS NOT NULL
      GROUP BY pc.domain
    ),
    pending_search_locations AS (
      SELECT
        pc.domain,
        string_agg(DISTINCT NULLIF(btrim(b."searchQuery"->>'location'), ''), ' | ') AS "searchLocations"
      FROM pending_candidates pc
      INNER JOIN "CrawlBatch" b ON b.id = pc."batchId"
      GROUP BY pc.domain
    ),
    pending_rows AS (
      SELECT
        COALESCE(c.id, pl.id) AS id,
        pl.domain,
        COALESCE(c."baseUrl", CASE WHEN pl.domain LIKE '%.local' THEN '' ELSE COALESCE(NULLIF(pl.url, ''), '') END) AS "baseUrl",
        COALESCE(NULLIF(p.name, ''), NULLIF(c.name, ''), NULLIF(pl."orgName", ''), NULLIF(pl.title, ''), '') AS "displayName",
        pl."createdAt" AS "fetchedAt",
        CASE
          WHEN p.emails IS NOT NULL THEN p.emails
          WHEN pl."extractedEmail" IS NOT NULL AND pl."extractedEmail" <> ''
          THEN jsonb_build_array(pl."extractedEmail")
          ELSE '[]'::jsonb
        END AS emails,
        COALESCE(p."socialLinks", '{}'::jsonb) AS "socialLinks",
        COALESCE(NULLIF(p.location, ''), pl."extractedAddress") AS location,
        pl."extractedEmail",
        (
          CASE
            WHEN jsonb_typeof(COALESCE(p.emails, '[]'::jsonb)) = 'array'
            THEN jsonb_array_length(COALESCE(p.emails, '[]'::jsonb)) > 0
            ELSE false
          END
          OR (pl."extractedEmail" IS NOT NULL AND pl."extractedEmail" <> '')
        ) AS "hasEmail",
        (pl.domain NOT LIKE '%.local') AS "hasWebsite",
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
        CASE WHEN (
          COALESCE(pl."extractedFrom", '') ILIKE '%goldenpages.bg%'
          OR COALESCE(pl.url, '') ILIKE '%goldenpages.bg%'
        ) THEN 'yellow_pages' ELSE 'other' END AS source,
        pt.keywords,
        psl."searchLocations",
        concat_ws(' ', pl.url, pl."extractedFrom") AS "sourceUrls",
        COALESCE(pl.verified, false) AS verified,
        pl.status
      FROM pending_latest pl
      LEFT JOIN "Company" c
        ON c.domain = pl.domain
       AND EXISTS (
         SELECT 1 FROM "TenantCompany" tc
         WHERE tc."companyId" = c.id AND tc."tenantId" = ${tenantId}
       )
      LEFT JOIN "CompanyProfile" p ON p."companyId" = c.id
      LEFT JOIN pending_terms pt ON pt.domain = pl.domain
      LEFT JOIN pending_search_locations psl ON psl.domain = pl.domain
    ),
    excluded_companies AS (
      SELECT
        c.id,
        c.domain,
        c."baseUrl",
        COALESCE(NULLIF(p.name, ''), NULLIF(c.name, ''), '') AS "displayName",
        MAX(tc."createdAt") AS "fetchedAt",
        p.emails,
        p."socialLinks",
        p.location,
        NULL::text AS "extractedEmail",
        (
          CASE
            WHEN jsonb_typeof(COALESCE(p.emails, '[]'::jsonb)) = 'array'
            THEN jsonb_array_length(COALESCE(p.emails, '[]'::jsonb)) > 0
            ELSE false
          END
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
        'other'::text AS source,
        NULL::text AS keywords,
        NULL::text AS "searchLocations",
        NULL::text AS "sourceUrls",
        BOOL_OR(tc.verified) AS verified,
        'rejected'::text AS status
      FROM "TenantCompany" tc
      INNER JOIN "Company" c ON c.id = tc."companyId"
      LEFT JOIN "CompanyProfile" p ON p."companyId" = c.id
      WHERE tc."tenantId" = ${tenantId}
        AND tc.excluded = true
        AND c.domain NOT IN (SELECT domain FROM approved_domains)
        AND c.domain NOT IN (SELECT domain FROM pending_latest)
      GROUP BY c.id, c.domain, c."baseUrl", p.name, c.name, p.emails, p."socialLinks", p.location
    ),
    catalog AS (
      SELECT * FROM enriched
      UNION ALL
      SELECT * FROM contact_only
      UNION ALL
      SELECT * FROM pending_rows
      UNION ALL
      SELECT * FROM excluded_companies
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
  const statuses = filters.statuses?.length ? filters.statuses : ['approved'];
  parts.push(Prisma.sql`e.status IN (${Prisma.join(statuses.map((status) => Prisma.sql`${status}`))})`);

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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isCatalogItemId(value: string): boolean {
  return UUID_RE.test(value);
}

function asRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, url] of Object.entries(value as Record<string, unknown>)) {
    if (typeof url === 'string' && url.trim()) out[key] = url.trim();
  }
  return out;
}

function asTeam(value: unknown): CatalogTeamMember[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const row = item as Record<string, unknown>;
    const member: CatalogTeamMember = {
      name: typeof row.name === 'string' ? row.name : undefined,
      position: typeof row.position === 'string' ? row.position : undefined,
      email: typeof row.email === 'string' ? row.email : undefined,
      linkedin: typeof row.linkedin === 'string' ? row.linkedin : undefined,
    };
    return member.name || member.position || member.email || member.linkedin ? [member] : [];
  });
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function searchHitFromBatch(batch: {
  id: string;
  createdAt: Date;
  searchQuery: unknown;
}): CatalogSearchHit {
  const query = batch.searchQuery && typeof batch.searchQuery === 'object' && !Array.isArray(batch.searchQuery)
    ? batch.searchQuery as Record<string, unknown>
    : {};
  return {
    batchId: batch.id,
    persona: typeof query.persona === 'string' ? query.persona : '',
    keywords: typeof query.keywords === 'string' ? query.keywords : '',
    location: typeof query.location === 'string' ? query.location : '',
    fetchedAt: batch.createdAt.toISOString(),
  };
}

function sourceFromUrls(urls: Array<string | null | undefined>): CatalogSource {
  return urls.some((url) => isYellowPagesUrl(url)) ? 'yellow_pages' : 'other';
}

async function loadCompanyDetails(tenantId: string, companyId: string): Promise<CatalogCompanyDetails | null> {
  const company = await prisma.company.findFirst({
    where: {
      id: companyId,
      tenantCompanies: { some: { tenantId } },
    },
    include: {
      profile: true,
      personalizedContent: true,
      tenantCompanies: {
        where: { tenantId },
        include: { sourceBatch: true },
        orderBy: { createdAt: 'desc' },
      },
    },
  });
  if (!company) return null;

  const batchIds = company.tenantCompanies.map((link) => link.sourceBatchId);
  const candidates = batchIds.length === 0 ? [] : await prisma.discoveryCandidate.findMany({
    where: { batchId: { in: batchIds }, domain: company.domain },
    orderBy: { createdAt: 'desc' },
  });

  const profile = company.profile;
  const emails = uniqueStrings([
    ...asStringArray(profile?.emails),
    ...candidates.map((candidate) => candidate.extractedEmail),
  ]);
  const phones = uniqueStrings([
    ...asStringArray(profile?.phones),
    ...candidates.map((candidate) => candidate.extractedPhone),
  ]);
  const socialLinks = asRecord(profile?.socialLinks);
  const sourceUrls = uniqueStrings(candidates.flatMap((candidate) => [candidate.url, candidate.extractedFrom]));
  const hasWebsite = !isContactOnlyDomain(company.domain);
  const fetchedAt = company.tenantCompanies[0]?.createdAt ?? company.createdAt;
  const keywords = uniqueStrings(
    company.tenantCompanies.flatMap((link) => {
      const hit = searchHitFromBatch(link.sourceBatch);
      return [hit.keywords, hit.persona];
    }),
  ).join(', ');

  return {
    id: company.id,
    kind: 'company',
    domain: hasWebsite ? company.domain : '',
    name: profile?.name || company.name || '',
    website: websiteFor(company.domain, company.baseUrl, hasWebsite),
    source: sourceFromUrls(sourceUrls),
    fetchedAt: fetchedAt.toISOString(),
    keywords,
    hasEmail: emails.length > 0,
    hasWebsite,
    hasSocial: Object.keys(socialLinks).length > 0,
    emails,
    socialNetworks: Object.keys(socialLinks),
    location: profile?.location || candidates.find((candidate) => candidate.extractedAddress)?.extractedAddress || '',
    verified: company.tenantCompanies.some((link) => link.verified && !link.excluded),
    status: company.tenantCompanies.some((link) => !link.excluded)
      ? 'approved'
      : candidates.some((candidate) => candidate.status === 'REVIEW')
        ? 'review'
        : 'rejected',
    phones,
    socialLinks,
    description: profile?.description || '',
    industry: profile?.primaryIndustry || '',
    services: asStringArray(profile?.services),
    representedBrands: asStringArray(profile?.representedBrands),
    targetCustomers: profile?.targetCustomers || '',
    team: asTeam(profile?.team),
    history: profile?.history || '',
    crawlStatus: company.crawlStatus,
    crawlNote: company.crawlNote || '',
    lastCrawledAt: company.lastCrawledAt?.toISOString() || '',
    snippet: candidates.find((candidate) => candidate.snippet)?.snippet || '',
    sourceUrls,
    searches: company.tenantCompanies.map((link) => searchHitFromBatch({
      ...link.sourceBatch,
      createdAt: link.createdAt,
    })),
    completionScore: profile?.completionScore ?? 0,
    emailSubject: company.personalizedContent?.emailSubject || '',
    fullMessage: company.personalizedContent?.fullMessage || '',
  };
}

async function loadContactDetails(tenantId: string, candidateId: string): Promise<CatalogCompanyDetails | null> {
  const candidate = await prisma.discoveryCandidate.findFirst({
    where: {
      id: candidateId,
      batch: { tenantId },
    },
    include: { batch: true },
  });
  if (!candidate) return null;

  if (!isContactOnlyDomain(candidate.domain)) {
    const company = await prisma.company.findFirst({
      where: { domain: candidate.domain, tenantCompanies: { some: { tenantId } } },
      select: { id: true },
    });
    if (company) return loadCompanyDetails(tenantId, company.id);
  }

  const related = await prisma.discoveryCandidate.findMany({
    where: {
      domain: candidate.domain,
      batch: { tenantId },
    },
    include: { batch: true },
    orderBy: { createdAt: 'desc' },
  });
  const latest = related[0] ?? candidate;
  const emails = uniqueStrings(related.map((item) => item.extractedEmail));
  const phones = uniqueStrings(related.map((item) => item.extractedPhone));
  const sourceUrls = uniqueStrings(related.flatMap((item) => [item.url, item.extractedFrom]));
  const keywords = uniqueStrings(
    related.flatMap((item) => {
      const hit = searchHitFromBatch(item.batch);
      return [hit.keywords, hit.persona];
    }),
  ).join(', ');

  return {
    id: latest.id,
    kind: isContactOnlyDomain(latest.domain) ? 'contact' : 'company',
    domain: isContactOnlyDomain(latest.domain) ? '' : latest.domain,
    name: latest.orgName || latest.title || '',
    website: isContactOnlyDomain(latest.domain) ? '' : (latest.url || `https://${latest.domain}`),
    source: sourceFromUrls(sourceUrls),
    fetchedAt: latest.createdAt.toISOString(),
    keywords,
    hasEmail: emails.length > 0,
    hasWebsite: !isContactOnlyDomain(latest.domain),
    hasSocial: false,
    emails,
    socialNetworks: [],
    location: latest.extractedAddress || '',
    verified: related.some((item) => item.verified && item.status === 'KEPT'),
    status: related.some((item) => item.status === 'KEPT')
      ? 'approved'
      : related.some((item) => item.status === 'REVIEW')
        ? 'review'
        : 'rejected',
    phones,
    socialLinks: {},
    description: latest.snippet || '',
    industry: '',
    services: [],
    representedBrands: [],
    targetCustomers: '',
    team: [],
    history: '',
    crawlStatus: '',
    crawlNote: '',
    lastCrawledAt: '',
    snippet: latest.snippet || '',
    sourceUrls,
    searches: related.map((item) => searchHitFromBatch({
      ...item.batch,
      createdAt: item.createdAt,
    })),
    completionScore: 0,
    emailSubject: '',
    fullMessage: '',
  };
}

async function refreshBatches(tenantId: string, batchIds: string[]): Promise<void> {
  for (const batchId of uniqueStrings(batchIds)) {
    await refreshBatchProgress(batchId, tenantId);
  }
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

  async getDetails(tenantId: string, id: string): Promise<CatalogCompanyDetails | null> {
    if (!isCatalogItemId(id)) return null;
    return (await loadCompanyDetails(tenantId, id)) ?? (await loadContactDetails(tenantId, id));
  },

  async verify(tenantId: string, id: string): Promise<CatalogCompanyDetails | null> {
    const details = await CompanyCatalogService.getDetails(tenantId, id);
    if (!details || details.status !== 'approved') return null;

    if (details.kind === 'company') {
      await prisma.tenantCompany.updateMany({
        where: { tenantId, companyId: details.id, excluded: false },
        data: { verified: true },
      });
    } else {
      const current = await prisma.discoveryCandidate.findFirst({
        where: { id: details.id, batch: { tenantId } },
        select: { domain: true },
      });
      if (!current) return null;
      await prisma.discoveryCandidate.updateMany({
        where: { domain: current.domain, status: 'KEPT', batch: { tenantId } },
        data: { verified: true },
      });
    }

    return CompanyCatalogService.getDetails(tenantId, details.id);
  },

  async remove(tenantId: string, id: string): Promise<boolean> {
    const details = await CompanyCatalogService.getDetails(tenantId, id);
    if (!details || details.status !== 'approved') return false;

    if (details.kind === 'company') {
      const links = await prisma.tenantCompany.findMany({
        where: { tenantId, companyId: details.id, excluded: false },
        select: { sourceBatchId: true },
      });
      const company = await prisma.company.findUnique({
        where: { id: details.id },
        select: { domain: true },
      });
      await prisma.tenantCompany.updateMany({
        where: { tenantId, companyId: details.id },
        data: { excluded: true },
      });
      if (company) {
        await prisma.discoveryCandidate.updateMany({
          where: {
            domain: company.domain,
            status: 'KEPT',
            batch: { tenantId },
          },
          data: { status: 'EXCLUDED' },
        });
      }
      await refreshBatches(tenantId, links.map((link) => link.sourceBatchId));
      return true;
    }

    const current = await prisma.discoveryCandidate.findFirst({
      where: { id: details.id, batch: { tenantId } },
      select: { domain: true },
    });
    if (!current) return false;
    await prisma.discoveryCandidate.updateMany({
      where: { domain: current.domain, status: 'KEPT', batch: { tenantId } },
      data: { status: 'EXCLUDED' },
    });
    return true;
  },
};
