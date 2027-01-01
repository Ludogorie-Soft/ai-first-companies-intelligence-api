# Implementation plan: directory search before Google

This file is self-contained: it is meant to be implemented by an LLM or developer with no access to the conversation that produced it. Facts marked **Measured** were checked on 2026-12-31. Phases 1–6 are implemented. Phase 7 docs are in place; enabling directories and comparing searches is an owner step.

## 1. Goal

Persona search currently builds its list of companies from Google via Playwright, which is unstable (CAPTCHAs, 403s). Add directory sources that run **before** Google, and run Google only when the directories did not find enough companies.

```
CompanyBook API → Golden Pages (+ ngobg.info for NGO searches) → Google, only if still short
        → merge → qualify → save candidates → crawl accepted companies that have a website
```

### Decisions already made by the product owner

| Topic | Decision |
|---|---|
| Company without a website | Use its email domain if that is not a free provider and the site opens. Otherwise keep it as a **contact-only lead** that is never crawled. Do not look it up on Google. A CompanyBook company that is active in the registry is kept when we have its email, even if the register has no website, phone, address or description. |
| Google | Runs only when directories return fewer crawlable companies than `maxResults`. |
| firma.bg | Not used. `robots.txt` blocks its filters and pagination. |
| papagal.bg | Not used. It answers automated requests with a bot check (HTTP 403). Do not try to bypass it. |
| CompanyBook | Used as a lead source through its official API. |
| Active check | Basic: if the website opens, the company counts as active. CompanyBook leads also use the registry status. |
| Usage | Internal company tool, not offered to customers for now. |

### Out of scope

- Reading the company ID (ЕИК) from websites, and VIES VAT checks. Good follow-ups, see section 9.
- Frontend changes (separate repository). Section 8 lists what it needs.

## 2. Rules for the implementer

- Create a branch from `main`. Work in the phases of section 6, one commit or PR per phase.
- **Never print, log or commit secrets.** `COMPANYBOOK_API_KEY` is already in `.env`, which is git-ignored.
- **Do not run `npm run db:migrate`, `prisma migrate dev` or `db:push` before the owner confirms which database `DATABASE_URL` points to.** It may be the shared Neon database. Write the migration SQL by hand in `prisma/migrations/<timestamp>_<name>/migration.sql`, like the existing ones, then run `npm run db:generate`.
- The free CompanyBook plan allows 100 requests a day. Unit tests must never call any live site.
- Follow the existing style: comments explain *why*, and user-facing `detail` strings are in Bulgarian.
- **Test baseline (Measured):** `npx tsc --noEmit -p .` is clean. `npx jest` reports 23 suites passed, 17 failed, 419 tests passed. The visible failures are older script-style files with no Jest tests ("must contain at least one test") or that crash the Jest worker. Record the list of failing suites before starting, and do not add to it. New tests must use `describe`/`test`.

## 3. How the code works today

| File | Role |
|---|---|
| `src/services/discovery/index.ts` | `DiscoveryOrchestrator.discover()`: runs all sources, classifies, normalizes, qualifies |
| `src/services/discovery/types.ts` | `DiscoverySource`, `DiscoverySourceResult`, `ReasonCode`, `DecisionStage`, `signal()` |
| `src/services/discovery/sources/SearchDiscoverySource.ts` | Google search plus Groq filter, through `discoverSites()` |
| `src/services/discovery/sources/EducationRegistrySource.ts` | Extra education queries. **Also uses Google**, through `rawSearch()` |
| `src/services/discovery.ts` | `discoverSites()`, blocklists (`SKIP_SUFFIXES`), `groqRelevanceFilter()`, `OBLAST_TOWNS`. Note: this file and the `discovery/` folder share a name |
| `src/services/discovery/CandidateNormalizer.ts` | Deduplicates by domain, email, phone or name |
| `src/services/discovery/CandidateQualifier.ts` | The only place that decides ACCEPT / REVIEW / REJECT. Accept at 60 or more, review from 40 |
| `src/services/discovery/locationMatch.ts` | `locationSignal()`, `OBLAST_SEATS`, `transliterate()` |
| `src/services/discovery/discoveryKey.ts` | `FILTER_VERSION`, cache key |
| `src/services/discovery/discoveryCache.ts` | Reuses results of an identical search for 30 days |
| `src/worker/index.ts` | `processDiscoverJob()`, `enqueueCrawlsFromEntries()`: saves candidates and queues crawls |
| `src/lib/nationwideRegionState.ts`, `nationwideBudget.ts` | Nationwide search: 28 region jobs sharing one budget |
| `src/worker/crawlErrors.ts` | `resolvesInDns()`, `classifyCrawlError()`, reusable for the website check |
| `src/api/routes/batches.ts` | `PATCH /:id/candidates/:domain` (include / exclude / reject) |
| `src/services/export.ts` | CSV/XLSX export, built only from `Company` rows |

`location` is always one of the 28 oblasts (see `oblasts.ts`), for example `област Варна`, `София-град` or `Софийска област`. `persona` and `keywords` are free text, usually Bulgarian.

### Traps to know about

1. **ID collision (existing bug).** Companies without a domain get the ID `extracted-<hex>.local`, where the hex is cut to 16 characters: 8 bytes, or about 4 Cyrillic letters. "АДВОКАТ ДОНКА КОСТОВА" and "АДВОКАТ ПЛАМЕН МАНОЛОВ" get the **same ID**, and `createMany({ skipDuplicates: true })` silently drops all but one.
2. **Including a `.local` candidate (existing bug).** The `include` action queues a crawl of `https://extracted-….local`.
3. **Confidence is added twice if a candidate is qualified twice.** `decide()` does not change the candidate, but the orchestrator then writes `candidate.confidence = decision.confidence`. When counting results between stages, call `decide()` and discard the result.
4. **Social links are fatal.** The qualifier rejects any candidate whose `domain` or `websiteUrl` is a social platform. A directory lead whose "website" is a Facebook page must have both fields left empty.
5. **Addresses cause false location conflicts.** Street names look like towns. Directory sources must attach their own location signal (`stage: 'location'`), which makes the qualifier skip its text scan.
6. **Upper-case towns.** Golden Pages profiles return `ВАРНА`. `extractSettlements()` only recognizes `Варна`, so convert to title case first.
7. **Groq's free tier has a budget of about 8,000 tokens per minute.** Never send a whole category list in one prompt.
8. **A Google failure throws `SearchProviderError`,** which marks the batch `FAILED`. In a nationwide search it also aborts all pending regions.
9. **The primary reason of an accepted lead is its first ACCEPT signal,** so signal order matters.

## 4. Source reference

### 4.1 CompanyBook API

- Docs: https://companybook.bg/docs?lang=en and https://companybook.bg/llms.txt
- Base URL `https://api.companybook.bg`, header `X-API-Key: <COMPANYBOOK_API_KEY>`.

**Search:** `GET /api/v2/companies/search`. One request, whatever the `limit` (max 1000).

| Parameter | Use |
|---|---|
| `nkid` | Activity code (КИД-2025), such as `69.20`. Matches the main activity only |
| `district` | EKATTE code, see below |
| `status=true` | Active only (`N`, `E`). Inactive are `L` (deleted) and `C` (terminated) |
| `has_website=true` | Has a website in the registry |
| `has_contact_data=true` | Has a phone, fax, email or website |
| `limit`, `offset` | Paging, first 1,000 matches at most |

Rows contain `uic, name, legalForm, status, district, vatRegistered, contactPresence{email,phone,website}, latestRevenue?`. They show only **whether** contacts exist. Search never returns the email address itself, so a details request is required to fetch it. `has_website=false` filters nothing; to find companies with an email and no website, search with `status=true` and `has_contact_data=true`, then keep rows whose `contactPresence.email` is true. Do not use `sort_by`, `revenue_range`, `registration_*` or `has_active_financial_data`: they return 403 on the free plan.

**Details:** `GET /api/companies/{uic}?with_data=true`. One request per company. Use `company.contacts.{phone,email,url}`, `company.seat.{settlement,street,streetNumber,…}`, `company.status`, `company.nkids`, `company.subjectOfActivity`. Sample: https://companybook.bg/docs/samples/company-with-data.json. **Do not store managers, owners or history.** If the details contain an email, keep the company even when website, phone, address and description are all missing.

**Errors:** 401 bad key. 403 not allowed, do not retry. 429 `dailyAPILimitExceeded` or `dailyCompanyLimitExceeded`: stop until midnight Europe/Sofia. 429 `throttled`: wait for `Retry-After`.

**Plans:** Free 100 requests a day. Pro Lite €29.99/month, 1,000 a day. Pro €249.99/year, 3,000 a day. Prices exclude VAT.

**District codes**, keyed by `oblasts.ts` id:

```
софия SOF | софия област SFO | благоевград BLG | бургас BGS | варна VAR | велико търново VTR
видин VID | враца VRC | габрово GAB | добрич DOB | кърджали KRZ | кюстендил KNL | ловеч LOV
монтана MON | пазарджик PAZ | перник PER | плевен PVN | пловдив PDV | разград RAZ | русе RSE
силистра SLS | сливен SLV | смолян SML | стара загора SZR | търговище TGV | хасково HKV
шумен SHU | ямбол JAM
```

**Measured, region Varna, active companies:**

| Activity | Code | Active | With a website |
|---|---|---|---|
| Lawyers | 69.10 | 89 | 2 |
| Accounting | 69.20 | 1000+ | 63 |
| Hotels | 55.10 | 690 | 14 |
| Car repair | 95.31 | 1000+ | 8 |
| Dental | 86.23 | 590 | 6 |
| Software | 62.10 | 614 | 46 |
| Pharmacies | 47.73 | 481 | 1 |

- Of 593 companies with contact data, about 64% have an email and 84% a phone.
- Of 30 sampled companies with an email but no website, only 3 used their own domain, and 1 of those sites opened.
- Of 10 listed websites, 6 opened. The others: a dead domain, a certificate for another hostname, a literal `-`, and two addresses in one field (`www.a.com; www.b.com`).

**Conclusion:** CompanyBook gives few crawlable leads. Its main value is active companies whose email can be fetched from the details endpoint, including companies that have no website and no other contact fields. Google will still run for most searches.

**Activity code list:** https://www.companybook.bg/nkid-2025 has all 651 class codes in HTML-escaped JSON. After unescaping, entries look like `"code":[0,"69.10"],"name":[0,"Юридически дейности"],"category":[0,"class"]`.

### 4.2 Golden Pages (`https://www.goldenpages.bg`)

- `robots.txt`: `Crawl-delay: 2`; disallows `/bg/search/`, `/en/search/`, `/exit/`, `/hit/`, `/csrf/`. The `BizDevBot` user agent works (**Measured**).
- **Categories:** `/bg/classifiers` lists about 725 category links with Bulgarian names, such as `<a href="/bg/apteki/bulgaria">Аптеки</a>`. Remove `/bulgaria` to get the slug.
- **Towns of a category:** `/sitemapurl/classifier/<slug>.xml` lists every existing `/bg/<slug>/<town>` page. Always take town URLs from here. Multi-word towns use `+`: `stara+zagora`, `veliko+tarnovo`, `elin+pelin`.
- **Listing:** `/bg/<slug>/<town>`, then `/page/2` and so on, usually 10 per page. Contains JSON-LD `ItemList` → `itemListElement[].item` with `name`, `url`, `telephone`, `address.streetAddress`, `address.addressLocality`. A town page can include companies from nearby towns.
- **Profiles:** `/bg/o/<slug>` is a full profile, `/bg/b/<slug>` a basic one. JSON-LD `LocalBusiness` has `name`, `telephone`, `address`, and sometimes `description`, `email` and `url` (the website).
- **Measured:** 44 of 109 listings were full profiles. Of 16 full profiles opened, 6 had a website and 11 an email. Of 9 basic ones, 1 had a website and none an email. So open full profiles only, and take basic ones from the listing.

### 4.3 ngobg.info (`https://www.ngobg.info`)

- `robots.txt` is empty. Use the same 2-second delay.
- **Listing:** `/bg/organizations.html?ScopeOfActivity=<id>&Region=<Област>&OrgType=<id>&LastUpdate=<id>`, 20 per page. Next pages: `/bg/organizations/page_2.html?<same query>`.
- `Region` is the Bulgarian name (`Варна`, `Велико Търново`). There is a single `София` option, so check `Област` / `Град/Село` on the profile to separate the capital from the province.
- `OrgType`: 1 foundation, 2 association, 3 foreign branch, 4 informal group, 5 school board, 6 читалище.
- `LastUpdate=1`: profile updated within the last year, a useful activity signal.
- `ScopeOfActivity` (0 = all): 1 Браншови, 2 Етнически, 3 Законодателство/застъпничество, 4 Човешки права, 5 Здравеопазване, 6 Клубове по интереси, 7 Култура, 8 Международни/европейски, 9 МИГ, 10 Младежки, 11 Дарителство/доброволчество, 12 Икономическо развитие, 13 Образование, 14 Околна среда, 15 Деца, 16 Жени, 17 Професионални, 18 Местни общности, 19 Социални услуги, 20 IT, 21 Грантове, 22 Читалищни, 23 Спорт, 24 Друго.
- **Profile:** `/bg/organizations/<id>-<slug>.html`. Plain HTML with the labels `Област:`, `Град/Село:`, `Адрес:`, `Телефони:`, `Ел. поща:`, `Интернет страница:`. Ignore links to ngobg.info itself. **Do not store `Лице за контакт`** (a named person).

## 5. Design

### 5.1 New files

```
src/services/discovery/directories/
  DirectoryHttpClient.ts    rate limit, robots.txt, timeout, request cap
  directoryCache.ts         read/write DirectoryCache
  CategoryMatcher.ts        persona → category slugs or activity codes
  websiteResolver.ts        clean URL, email-domain fallback, website check
  toCandidate.ts            DirectoryLead → DiscoverySourceResult
  kid2025.ts                generated list of { code, name }
src/services/discovery/sources/
  CompanyBookSource.ts   GoldenPagesSource.ts   NgoPortalSource.ts
src/lib/companyBookClient.ts
scripts/generate-kid2025.ts
```

Shared shape produced by every directory source:

```ts
interface DirectoryLead {
  source: 'companybook' | 'goldenpages' | 'ngobg';
  name: string;
  profileUrl: string;      // unique per company
  listUrl: string;         // page or search it came from
  email?: string; phone?: string; website?: string;
  address?: string; settlement?: string; description?: string;
  registryActive?: boolean; // true only for CompanyBook status N or E
  // A CompanyBook lead may have only name + email. That is enough to keep it.
}
```

### 5.2 Type changes (`types.ts`)

- `DiscoverySource` gets `readonly stage?: 'directory' | 'search'`, default `'search'`, so existing sources and tests keep working.
- New `ReasonCode`s: `NO_WEBSITE` (accept, contact-only), `WEBSITE_UNREACHABLE` (review), `WEBSITE_PARKED` (review), `ACTIVE_IN_REGISTRY` (accept).
- New `DecisionStage`: `'directory'`.
- `OrchestrationResult` gets `warnings: Array<'google_failed' | 'companybook_limit'>`.

### 5.3 Mapping a lead to a candidate (`toCandidate.ts`)

- `sourceType: 'directory'`, `pageType: 'TARGET_ORGANIZATION'`, `sourceUrl: profileUrl`, `extractedFromUrl: listUrl`, `confidence: 60`. The qualifier's existing +10 for extracted leads brings it to 70.
- Always attach a location signal from `locationSignal('гр. ' + titleCase(settlement), input.location, { source: 'address' })`. On conflict, drop the lead: the directory itself says it is in another region. On `unknown`, attach nothing.
- `phone`: first number only, if the field holds several.
- For a contact-only lead, put `NO_WEBSITE` **first** in `signals` so it becomes the primary reason.

### 5.4 Website and active check (`websiteResolver.ts`)

1. **Clean:** trim, split on `;`, `,` or whitespace, take the first valid value, add `https://` if missing. Reject values without a dot, such as `-`. Treat social platforms (`isSocialPlatform`) and `isNonCrawlablePlatform` hosts as no website.
2. **Fallback:** if there is no website, use the email domain unless it is a free or ISP provider. Start with: gmail, googlemail, yahoo, hotmail, outlook, live, msn, icloud, abv.bg, mail.bg, dir.bg, gbg.bg, mail.ru, yandex, proton, protonmail. A lead whose email domain does not open becomes contact-only.
3. **Check:** `resolvesInDns()`, then fetch with a 10-second timeout. Try `https`, then `http`, and with or without `www`. Store the final hostname after redirects as `domain`.
4. **Parked page:** look for clear phrases in title and text ("domain is for sale", "buy this domain", "домейнът се продава", "parked") or a redirect to a known parking host. Keep the list small to avoid false positives.

| Result | CompanyBook lead | Golden Pages / ngobg lead |
|---|---|---|
| Opens, including 401/403/429 (site exists but blocks bots) | Accept | Accept, counts as active |
| Dead, timeout or 5xx | Contact-only, still active in the registry | Review, `WEBSITE_UNREACHABLE` |
| Parked | Contact-only | Review, `WEBSITE_PARKED` |
| No website | Contact-only. Keep the lead when it has an email, even if phone, address and description are missing | Contact-only, `detail` says activity is unverified |

Run at most 5 checks at once. Google leads are not checked here, because the crawler already records why a site failed.

### 5.5 Category matching (`CategoryMatcher.ts`)

One implementation for both lists (651 activity codes, about 725 Golden Pages categories):

1. One small Groq call turns persona and keywords into 5–10 Bulgarian terms, including official wording ("адвокати" → "юридически дейности").
2. Local word-stem overlap ranks the list. Keep the top 40.
3. A second Groq call picks 0–3 entries from those 40 and says for each whether it is `exact` or `broader` than the persona. Discard any answer that is not in the 40.
4. Cache for 30 days by persona + keywords + list name.

Use `groqHeavyModel()`, `reasoningParams()` and `response_format: json_object`, as `discovery.ts` does. If Groq is unavailable, accept only a clear local match, otherwise return nothing. When nothing matches, the source returns `[]` and the next source runs.

**If a match is `broader`, or the user gave keywords,** send the leads through `groqRelevanceFilter()` before returning them. Export it, pass name, description, address and category as title/snippet, and copy the resulting signals back. Its prompt asks about a *website*, so add a variant that asks whether the *organization* matches.

### 5.6 Orchestrator flow

```
limit = input.maxResults ?? 50;  if (limit <= 0) return empty result
for each directory source that canHandle(input):
    raw += source.discover(input)          // on error: log and continue
    if (countCrawlable(raw) >= limit) break
if (countCrawlable(raw) < limit && !options.skipSearch):
    await options.onBeforeSearch?.()
    try   raw += all search-stage sources
    catch SearchProviderError:
        if (raw has at least one accepted lead) warnings += 'google_failed'
        else throw                          // same behavior as today
then the existing steps: classify → fetch list pages → extract → normalize → qualify
```

`countCrawlable` = normalize, `decide()` without saving the result (trap 3), then count ACCEPT with a real domain that is not a non-crawlable platform. Contact-only leads do not count towards `maxResults`.

`onBeforeSearch` is the worker's `pauseCrawlsForDiscovery`. Crawls then keep running during the directory stage and pause only for Google. Keep `resumeCrawlsAfterDiscovery()` in `finally`.

### 5.7 Configuration (add to `.env.example`)

```
DIRECTORY_SEARCH_ENABLED=false           # master switch; false = current behavior
COMPANYBOOK_ENABLED=false                # see section 7 before enabling
COMPANYBOOK_API_KEY=
COMPANYBOOK_MAX_REQUESTS_PER_SEARCH=40   # ~2 searches a day on the free plan
COMPANYBOOK_MAX_CONTACT_ONLY=20          # contact-only leads per search
DIRECTORY_MAX_REQUESTS_PER_SEARCH=60     # per site; at 2 s apart about 2 minutes
```

The key must also be set on the machine that runs the worker.

## 6. Phases

### Phase 1: fix existing bugs

- [x] `src/worker/index.ts`: move the synthetic ID into an exported helper. Use the first 16 hex characters of SHA-256 over name + phone + email + source URL. Keep the format `extracted-<hash>.local`.
- [x] `src/api/routes/batches.ts`: `include` on a `.local` candidate sets it to `KEPT` without creating a `Company` or queueing a crawl, and returns `{ ok: true, crawlTriggered: false, reason: 'no_website' }`.
- [x] `CandidateNormalizer`: strip trailing legal forms (ЕООД, ООД, ЕАД, АД, ЕТ, СД, КД) when comparing names. Do not merge two candidates **by name alone** if both have a domain and the domains differ.

**Done when:** tests show two "АДВОКАТ …" companies get different IDs, the same company always gets the same ID, and "Фирма ЕООД" merges with "ФИРМА".

### Phase 2: shared directory layer

- [x] Prisma model and SQL migration: `DirectoryCache { id, key @unique, payload Json, fetchedAt, expiresAt @@index }`. Lifetimes: categories, sitemaps and category matches 30 days; listings, profiles and CompanyBook responses 7 days. Cache parsed fields only, never raw pages or personal fields we do not use.
- [x] `DirectoryHttpClient`: one request at a time per host across the whole process, at least 2 seconds apart, 15-second timeout, one retry on 5xx or timeout. Follow `robots.txt` (cache it for a day). User agent `Mozilla/5.0 (compatible; BizDevBot/1.0; +https://ludogoriesoft.com)`. On 403 or 429, stop using that host for the rest of the search. **Never work around a block.**
- [x] `websiteResolver`, `toCandidate`, `CategoryMatcher`, `scripts/generate-kid2025.ts` and its output `kid2025.ts`.

**Done when:** unit tests cover request spacing, robots rules, the request cap, every URL case in section 4.1, each row of the table in 5.4, and matching for `адвокати`, `счетоводни къщи`, `хотели`, `зъболекари`, `автосервизи` and `софтуерни фирми`, with Groq mocked.

### Phase 3: orchestrator, Google fallback and contact-only leads

Build this before the sources, using fake sources in tests.

- [x] Implement the flow in 5.6. `SearchDiscoverySource` and `EducationRegistrySource` stay in the search stage. Directory sources are registered only when `DIRECTORY_SEARCH_ENABLED=true`.
- [x] Worker: when `warnings` is not empty, complete the batch, store a readable `_warningNote` in `searchQuery`, and set the batch's `discoveryKey` to `null` so partial results are not reused for 30 days.
- [x] Nationwide: when directories are enabled and Google fails in one region, set `searchDisabled: true` in the batch's `searchQuery` instead of `providerAbort`. `claimNationwideRegion` returns the flag, and remaining regions run with `skipSearch`. A region with no leads and a failed Google is `failed`, but does not stop the others. With directories disabled, keep today's behavior.
- [x] `src/services/export.ts`: for persona batches, add contact-only leads (`KEPT` candidates whose domain ends in `.local`) with name, email, phone and address. Website stays **empty**, never the `.local` address. Crawl Status is `NOT_CRAWLED`.
- [x] Add `goldenpages.bg`, `ngobg.info` and `companybook.bg` to `SKIP_SUFFIXES`. Also stop the orchestrator's list-page step from fetching these hosts, because that would bypass the 2-second delay.
- [x] Raise `FILTER_VERSION` to `v3` and update `discoveryKey.test.ts`.

**Done when:** tests prove that Google is not called when directories find enough; that it is called when they do not; that a Google failure with directory leads completes the batch and is not cached; that a Google failure without leads still fails it; that confidence is not added twice; and that nationwide regions continue after a Google failure. All existing orchestrator tests pass.

### Phase 4: Golden Pages source

- [x] Match categories, then load each category's sitemap and select the oblast's towns: `OBLAST_TOWNS` first (largest), then other `OBLAST_SEATS`. Compare using `transliterate()` with spaces as `+`.
- [x] Read listings town by town. Open `/o/` profiles only. Stop when there are enough crawlable leads or the request cap is reached.
- [x] Keep at most `maxResults` contact-only leads.

**Done when:** parser tests pass on small saved pages (full and basic profile, listing, sitemap, page without JSON-LD), and a live run of `scripts/test-discovery.ts` for `адвокати` in `област Варна` returns sensible leads.

### Phase 5: CompanyBook source

Runs **first** in the directory stage. Registered only when `COMPANYBOOK_ENABLED=true` and a key is present.

- [x] For each matched code: search with `nkid`, `district`, `status=true`, `has_website=true`, `limit=1000`. Fetch details until there are enough crawlable leads or the cap is reached.
- [x] Then search active companies with `status=true` and `has_contact_data=true`. Keep rows whose `contactPresence.email` is true **even when `contactPresence.website` is false**. Search does not return the email value, so fetch details to get `company.contacts.email`. Rank those rows locally before spending requests, because results come back roughly alphabetically: email and phone both present, then `latestRevenue` present, then `vatRegistered`. Fetch details for up to `COMPANYBOOK_MAX_CONTACT_ONLY`.
- [x] Keep an active company when the details include an email, even if website, phone, address and description are all missing. A name plus an email is a usable contact-only lead.
- [x] Skip companies whose detailed `status` is not `N` or `E`. Add an `ACTIVE_IN_REGISTRY` signal to the rest.
- [x] On a daily limit, stop calling the API until midnight Europe/Sofia, keep the leads found so far, and add the `companybook_limit` warning.

**Done when:** tests with mocked responses cover both searches, ranking, the per-search cap, each error type, that the key never appears in logs or error messages, and that an active company with an email and no website is kept even when the details contain no other fields.

### Phase 6: ngobg.info source

- [x] `canHandle`: persona contains `нпо`, `неправителств`, `фондаци`, `сдружени`, `читалищ`, `асоциаци` or `ngo`. When it applies, run it **before** Golden Pages.
- [x] Choose `OrgType` and `ScopeOfActivity` from fixed keyword rules, otherwise `0`. Query `LastUpdate=1` first, then without it if still short.

**Done when:** parser tests pass on saved listing and profile pages, and the contact person is never stored.

### Phase 7: rollout

- [x] Extend `scripts/test-discovery.ts` to show each lead's source, contact-only leads and warnings.
- [x] Log one summary line per search: leads, crawlable and contact-only per source, requests used, and whether Google ran.
- [x] Update `README.md` and `.env.example`.
- [ ] Enable `DIRECTORY_SEARCH_ENABLED` with CompanyBook off. Compare about 5 searches with the old flow. Then enable CompanyBook once section 7 is settled.

## 7. Permissions and privacy (owner's tasks)

- [ ] **CompanyBook terms** (https://companybook.bg/terms): 13.1 allows integrating the data into your own systems for your own analysis, which fits internal use. But 13.4 prohibits extracting or reusing a substantial part to build or enrich another database, and repeated systematic extraction of smaller parts. Storage rights depend on the plan (13.2). **Get written confirmation for this use before setting `COMPANYBOOK_ENABLED=true` in regular use.** If the app is ever offered to customers, ask again, and credit CompanyBook as the source (13.3).
- [ ] **Golden Pages:** `robots.txt` reserves rights with `ai-train=no, use=reference`. Its terms of use were not found and need a review.
- [ ] **GDPR:** sole traders, lawyers and doctors are identifiable people. Agree on a legal basis, how long data is kept, and how people are informed and can opt out before contacting them.

If CompanyBook refuses, skip phase 5. Everything else works without it.

## 8. Frontend needs (separate repository)

- Labels for `NO_WEBSITE`, `WEBSITE_UNREACHABLE`, `WEBSITE_PARKED` and `ACTIVE_IN_REGISTRY`. Unknown codes are shown as raw text.
- A view for contact-only leads: `KEPT` candidates whose domain ends in `.local`. Use `orgName`, `extractedEmail`, `extractedPhone` and `extractedAddress`, and hide the fake domain. Show the lead when the only extra field is the email.
- Show `searchQuery._warningNote` on completed batches.
- Handle `{ crawlTriggered: false, reason: 'no_website' }` from the include action.

## 9. Possible follow-ups

- Read the ЕИК from crawled websites and look up the exact status in CompanyBook.
- VIES (`https://ec.europa.eu/taxation_customs/vies/rest-api/ms/BG/vat/<ЕИК>`), free and tested from Node. Only `isValid: true` is useful, because many active companies are not VAT-registered.
- Use directory email and phone when the crawl of a company's website finds none.
- Ask firma.bg for permission or a data feed.
