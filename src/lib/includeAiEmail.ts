/**
 * Whether a crawl should generate AI outreach text (AI Имейл / campaign email).
 * Default is skip: crawls still store the company summary (profile + services).
 */
export function parseIncludeAiEmail(value: unknown): boolean {
  return value === true || value === 'true' || value === '1';
}

export function includeAiEmailFromSearchQuery(searchQuery: unknown): boolean {
  if (!searchQuery || typeof searchQuery !== 'object') return false;
  return parseIncludeAiEmail((searchQuery as Record<string, unknown>).includeAiEmail);
}
