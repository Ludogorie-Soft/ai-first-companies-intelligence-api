import { parseSearchSocialNetworks, searchSocialNetworksFromSearchQuery } from '../searchSocialNetworks';

describe('parseSearchSocialNetworks', () => {
  test('defaults to skip unless the flag is explicitly true', () => {
    expect(parseSearchSocialNetworks(undefined)).toBe(false);
    expect(parseSearchSocialNetworks(null)).toBe(false);
    expect(parseSearchSocialNetworks(false)).toBe(false);
    expect(parseSearchSocialNetworks('false')).toBe(false);
    expect(parseSearchSocialNetworks('')).toBe(false);
    expect(parseSearchSocialNetworks(0)).toBe(false);
  });

  test('accepts boolean true and common form encodings', () => {
    expect(parseSearchSocialNetworks(true)).toBe(true);
    expect(parseSearchSocialNetworks('true')).toBe(true);
    expect(parseSearchSocialNetworks('1')).toBe(true);
  });
});

describe('searchSocialNetworksFromSearchQuery', () => {
  test('skips when the batch has no stored preference', () => {
    expect(searchSocialNetworksFromSearchQuery(null)).toBe(false);
    expect(searchSocialNetworksFromSearchQuery({})).toBe(false);
    expect(searchSocialNetworksFromSearchQuery({ emailLanguage: 'bg' })).toBe(false);
  });

  test('reads the stored crawl preference', () => {
    expect(searchSocialNetworksFromSearchQuery({ searchSocialNetworks: true })).toBe(true);
    expect(searchSocialNetworksFromSearchQuery({ searchSocialNetworks: false })).toBe(false);
  });
});
