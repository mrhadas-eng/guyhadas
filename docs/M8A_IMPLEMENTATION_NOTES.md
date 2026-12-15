# M8a: measurement foundations (implementation notes)

Status: implemented and tested on branch `claude/project-thread-468yse-m8a` (PR). **Not deployed.** Built on top of the Node 22 branch (PR #67), so merge #67 first.

M8a is milestone 1 of the development plan approved on 2026-12-15 ("GuyHadas Visibility OS: gaps, assumptions and development plan"). It builds the measurement data that M8 experiment measurement (M8b), GEO tracking and lead attribution all need, before any of them is built.

## What it adds

One explicit owner action, **מדידה → מגמות יומיות → "עדכון היסטוריה"**, which calls the new endpoint `visibilitySyncMeasurementHistory` (admin only, POST `{businessId}`, no schedule, as in M8 design AD-7). Each press fills in missing **final** days, newest first, up to 30 days per source, across a 120-day window that ends 4 days ago:

| Source | Governed operation | Stored in (create-only, one doc per business per date) |
|---|---|---|
| Search Console web: property totals, per page, query × page (paged with `startRow`) | `google.searchConsoleDailyHistory` | `gscDailyPages/{biz}_{date}` (totals + pages, the "day stored" marker) and `gscDailyQueryPage/{biz}_{date}` (compact query × page rows) |
| Search Console generative AI (AI Overviews, AI Mode) per page: `scope: "generativeAi"`, `type: "web"` | `google.searchConsoleDailyGenerativeAi` | `gscDailyGenAi/{biz}_{date}` (only dates from 2026-05-18, the API's first day) |
| GA4 per landing page × default channel group × host: `sessions`, `engagedSessions`, `keyEvents`, and `eventCount` filtered to `generate_lead` | `google.ga4DailyLandingPage` | `ga4DailyLandingPages/{biz}_{date}` |

Each run writes `measurementHistoryRuns/{biz}_{startedAtMs}` with a per-source summary (stored, remaining, provider calls, cache hits, stop reason). A lease lock `measurementHistoryLocks/{biz}` stops two runs overlapping.

The app reads these collections directly (equality query on `businessId`, so no new composite index) and shows the last 28 stored days against the 28 before them: Google clicks and impressions, AI-answer impressions, organic sessions and `generate_lead` per page, plus three daily charts. Pages from Search Console and GA4 are joined on **host + path** (`www.hagarlushi.com/אדריכלות`), which also keeps `lp.hagarlushi.com` pages apart from www pages when both report to the same GA4 property.

## Principles kept

- **Zero paid calls.** Only the free Search Console and GA4 Data APIs. Every call goes through `runGoverned` with `actualCostUsd: 0`. No Semrush, no LLM.
- **Explicit only.** Nothing runs on page load (the app test `noProviderCallOnRender` covers the new callable) and there is no schedule.
- **Immutable observations.** A stored day is never fetched again and never rewritten (`create()` only). A day missing from the store but present in the ledger (for example a crash between the two writes) is rebuilt from the governor's cache at $0.
- **Cache first, fail closed.** `cacheTtlMs: null` (final data does not change), quotas per business and global, circuit breaker. A blocked or failing source stops at once for that run (one ledger row, not 30) and does not stop the other sources.
- **Deterministic.** Rows are sorted and rounded the same way every time; the same API data produces byte-identical documents.
- **Nothing silent.** Days at the row cap or over the byte budget carry `possiblyTruncated` (and `trimmedForSize`); a day with no data is stored with `noData: true`; a not-connected source is `not_available`, never zero.

## Numbers (ASSUMPTIONS, in `functions/measurementHistoryConfig.js`)

- Lag 4 days (Search Console "final" data usually lands after 2-3 days; GA4 can change for about 72 hours).
- Window 120 days; 30 days per source per run (a full backfill takes 4 presses).
- A completely empty day newer than 7 days is not stored and its cache identity changes daily, so a later run asks again instead of freezing a not-yet-final day as empty.
- Query × page: pages of 1,000 rows, cap 5,000 per day; GA4 cap 2,000 rows per report per day; at most 700 KiB of rows per stored day (Firestore's document limit is 1 MiB, and the ledger row holds the same result).
- Quotas per operation: 150 calls per business per day, 600 per month; global 600 / 6,000.

## Governor change

`sumUsage` (quota counting) now reads a projection (`providerCalled`, `status`, `actualCostUsd`, `estimatedCostUsd`) instead of whole ledger rows. M8a ledger rows carry a day of rows as their cached `result`, and quota checks read many rows per call; without the projection every check would download those payloads. Behaviour is unchanged; both test fakes now support `select()` and the M8a tests assert the projection.

## Also fixed

`fetchGa4Snapshot` (the existing 28-day GA4 snapshot) requested the deprecated `conversions` metric. It now requests `keyEvents`; the stored field keeps the name `conversions` for the existing screens, and a `keyEvents` copy is added.

## Relation to the M8 design

M8a deliberately extends two decisions in `docs/M8_DESIGN.md`, approved with the development plan:

- §9 deferred page-level GA4. M8a adds the governed GA4 landing-page report (free), so stage C (leads, visits) can be measured per page.
- §10 rejected site-wide query × page history for cost and size. For the sites in scope (Hagar: about 24 pages) the size is small, the APIs are free, and the per-day cap and byte guard bound it. This closes the data gap in issue #40: page and query history now exists day by day. Wiring M4 to M6 and the M8 measurement engine to it is M8b.

Search Console dates are Pacific time; GA4 dates are the property's time zone. The two are stored side by side and never added together.

## Not verified (no live call was made)

- Live responses of the generative-AI scope for Hagar's property, and whether AI Mode data exists for Hebrew queries.
- That the GA4 report accepts `hostName` with `landingPage` and `sessions` (expected to be compatible; if not, the GA4 source stops with the API's message and the other sources continue).
- That `generate_lead` reaches GA4 from the live site (the Astro site sends it only after OfficeCRM confirms the lead; marking it as a key event is a GA4 setting).

## Deploy (owner, after merging #67 and then this PR)

The full list is PR #67's targeted command plus the new function (never the two V3 Semrush discovery functions), plus rules and the app:

```
npx firebase-tools deploy --project guyhadas-e38c4 --only functions:createMeetingDirect,functions:getAvailableSlots,functions:sendEmailDirect,functions:syncMeetingToGoogleCalendar,functions:visibilityAnalyzeBusiness,functions:visibilityBuildSearchSeeds,functions:visibilityCaptureBaseline,functions:visibilityConnectIntegration,functions:visibilityDailySync,functions:visibilityDisconnectIntegration,functions:visibilityDiscoverFromSearchConsole,functions:visibilityEnrichKeywordMetrics,functions:visibilityGetSemrushBalance,functions:visibilityListGa4Properties,functions:visibilityListSearchConsoleSites,functions:visibilityRecordImplementation,functions:visibilityRunDecisionEngine,functions:visibilityRunOpportunityEngine,functions:visibilityRunSearchIntelligence,functions:visibilityRunTracking,functions:visibilitySyncGa4,functions:visibilitySyncSearchConsole,functions:visibilitySyncMeasurementHistory,firestore:rules,hosting:app
```

Before the first press: the service account behind `VISIBILITY_GOOGLE_SA_KEY` needs access to the Search Console property (already used by M4) and **Viewer** on the GA4 property; the Google Analytics Data API must be enabled in the Google Cloud project (already used if "סנכרון עכשיו" for GA4 works).

## Tests

- `functions/test/measurementHistory.test.js` (21): window and day selection, paths and page keys, paging, stored shapes, no re-fetch, cache rebuild at $0, create-only immutability, determinism, fail closed on a missing cache index, quota block, provider error isolation, not connected, truncation and byte budget, recent empty days, old empty days, lock, projection, limits, security rules, endpoint export and no schedule, adapter request shapes.
- `app/test/trends.test.ts`: period comparison and the host + path join.
