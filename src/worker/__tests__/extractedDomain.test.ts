import { extractedLocalDomain, isContactOnlyDomain } from '../extractedDomain';

describe('extractedLocalDomain', () => {
  test('two "АДВОКАТ …" companies get different IDs', () => {
    const a = extractedLocalDomain({
      name: 'АДВОКАТ ДОНКА КОСТОВА',
      sourceUrl: 'https://example.bg/advokati',
    });
    const b = extractedLocalDomain({
      name: 'АДВОКАТ ПЛАМЕН МАНОЛОВ',
      sourceUrl: 'https://example.bg/advokati',
    });

    expect(a).toMatch(/^extracted-[0-9a-f]{16}\.local$/);
    expect(b).toMatch(/^extracted-[0-9a-f]{16}\.local$/);
    expect(a).not.toBe(b);
  });

  test('the same company always gets the same ID', () => {
    const input = {
      name: 'АДВОКАТ ДОНКА КОСТОВА',
      phone: '0893111111',
      email: 'donka@example.bg',
      sourceUrl: 'https://example.bg/advokati',
    };

    expect(extractedLocalDomain(input)).toBe(extractedLocalDomain({ ...input }));
  });

  test('a missing field is not treated as a different company from an empty one', () => {
    expect(extractedLocalDomain({ name: 'Фирма', sourceUrl: 'https://a.bg' }))
      .toBe(extractedLocalDomain({ name: 'Фирма', phone: '', email: '', sourceUrl: 'https://a.bg' }));
  });
});

describe('isContactOnlyDomain', () => {
  test('recognizes synthetic .local IDs', () => {
    expect(isContactOnlyDomain('extracted-0123456789abcdef.local')).toBe(true);
    expect(isContactOnlyDomain('example.bg')).toBe(false);
  });
});
