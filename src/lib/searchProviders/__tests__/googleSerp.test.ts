import {
  buildGoogleSearchUrl,
  isGoogleCaptchaPage,
  isGoogleConsentPage,
  isGoogleForbiddenPage,
  normalizeGoogleHref,
  parseGoogleSerp,
} from '../googleSerp';

const SERP_HTML = `
<html>
  <body>
    <div id="search">
      <div class="g">
        <a href="https://tehnomarket.bg/">
          <h3>Техномаркет — техника и лаптопи</h3>
        </a>
        <div class="VwiC3b">Магазин за техника в Плевен</div>
      </div>
      <div class="g">
        <a href="/url?q=https://laptop.bg/pleven&amp;sa=U">
          <h3>Лаптопи Плевен</h3>
        </a>
        <div class="VwiC3b">Официален сайт</div>
      </div>
      <div class="g">
        <a href="/goto?url=CAESENCRYPTED">
          <h3>Технополис Плевен</h3>
        </a>
        <cite>https://technopolis.bg › pleven</cite>
        <div class="VwiC3b">Магазин в Плевен</div>
      </div>
      <div class="g">
        <a href="https://www.google.bg/search?q=related">
          <h3>Google related</h3>
        </a>
      </div>
      <div class="g">
        <a href="https://www.googleadservices.com/pagead/aclk?ad=1">
          <h3>Sponsored shop</h3>
        </a>
      </div>
    </div>
  </body>
</html>
`;

describe('parseGoogleSerp', () => {
  test('extracts organic urls, titles and snippets', () => {
    const results = parseGoogleSerp(SERP_HTML);
    expect(results).toEqual([
      {
        url: 'https://tehnomarket.bg/',
        title: 'Техномаркет — техника и лаптопи',
        snippet: 'Магазин за техника в Плевен',
      },
      {
        url: 'https://laptop.bg/pleven',
        title: 'Лаптопи Плевен',
        snippet: 'Официален сайт',
      },
      {
        url: 'https://technopolis.bg/pleven',
        title: 'Технополис Плевен',
        snippet: 'Магазин в Плевен',
      },
    ]);
  });

  test('drops Google and ad destinations', () => {
    expect(normalizeGoogleHref('https://www.google.bg/search?q=x')).toBeNull();
    expect(normalizeGoogleHref('https://www.googleadservices.com/pagead/aclk?ad=1')).toBeNull();
  });
});

describe('Google block detection', () => {
  test('detects captcha / unusual traffic pages', () => {
    expect(isGoogleCaptchaPage('https://www.google.bg/sorry/index', '', '')).toBe(true);
    expect(isGoogleCaptchaPage('https://www.google.bg/search?q=x', 'Our systems have detected unusual traffic', '')).toBe(true);
    expect(isGoogleCaptchaPage('https://www.google.bg/search?q=x', SERP_HTML, 'магазин')).toBe(false);
  });

  test('detects consent walls', () => {
    expect(isGoogleConsentPage('https://consent.google.bg/', '', '')).toBe(true);
    expect(isGoogleConsentPage('https://www.google.bg/', '', 'Before you continue to Google')).toBe(true);
    expect(isGoogleConsentPage('https://www.google.bg/search?q=x', SERP_HTML, 'магазин')).toBe(false);
  });

  test('detects Google 403 forbidden pages', () => {
    expect(isGoogleForbiddenPage(403, '', '')).toBe(true);
    expect(isGoogleForbiddenPage(200, 'Your client does not have permission to get URL /search?q=x from this server.', 'Error 403 (Forbidden)!!1')).toBe(true);
    expect(isGoogleForbiddenPage(200, SERP_HTML, 'магазин')).toBe(false);
  });
});

describe('buildGoogleSearchUrl', () => {
  test('targets google.bg with Bulgarian locale', () => {
    const url = buildGoogleSearchUrl('магазин за техника област Плевен');
    expect(url.startsWith('https://www.google.bg/search?')).toBe(true);
    expect(url).toContain('hl=bg');
    expect(url).toContain('gl=bg');
    expect(url).not.toContain('start=');
  });

  test('asks for page 2 with start=10', () => {
    expect(buildGoogleSearchUrl('хотели Банско', 10)).toContain('start=10');
  });
});
