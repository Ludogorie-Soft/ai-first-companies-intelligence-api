/**
 * Whether a crawl should run an extra Google search for missing social-network
 * links. Default is skip: social URLs found on the company website are still
 * extracted and stored.
 */
export function parseSearchSocialNetworks(value: unknown): boolean {
  return value === true || value === 'true' || value === '1';
}

export function searchSocialNetworksFromSearchQuery(searchQuery: unknown): boolean {
  if (!searchQuery || typeof searchQuery !== 'object') return false;
  return parseSearchSocialNetworks((searchQuery as Record<string, unknown>).searchSocialNetworks);
}
