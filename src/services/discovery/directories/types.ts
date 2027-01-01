export interface DirectoryLead {
  source: 'companybook' | 'goldenpages' | 'ngobg';
  name: string;
  profileUrl: string;
  listUrl: string;
  email?: string;
  phone?: string;
  website?: string;
  address?: string;
  settlement?: string;
  description?: string;
  /** True only for CompanyBook status N or E. */
  registryActive?: boolean;
}

export type WebsiteCheckStatus = 'open' | 'unreachable' | 'parked' | 'none';

export interface ResolvedWebsite {
  status: WebsiteCheckStatus;
  domain?: string;
  websiteUrl?: string;
  usedEmailDomain?: boolean;
}

export interface CategoryEntry {
  id: string;
  name: string;
}

export interface CategoryMatch {
  id: string;
  name: string;
  fit: 'exact' | 'broader';
}

export const DIRECTORY_TTL_MS = {
  categories: 30 * 24 * 60 * 60 * 1000,
  sitemaps:   30 * 24 * 60 * 60 * 1000,
  matches:    30 * 24 * 60 * 60 * 1000,
  listings:    7 * 24 * 60 * 60 * 1000,
  profiles:    7 * 24 * 60 * 60 * 1000,
  companybook: 7 * 24 * 60 * 60 * 1000,
  robots:      1 * 24 * 60 * 60 * 1000,
} as const;
