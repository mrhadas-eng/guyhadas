// GuyHadas Visibility OS - M8a measurement foundations: Google adapters.
// Thin wrappers around the Search Console and GA4 Data APIs, one calendar day
// per call. No business logic, no Firestore: measurementHistoryStore.js calls
// these only from inside runGoverned (cache first, quota, fail closed, ledger).
// Both APIs are free (Google quota only); nothing here spends money.

const { google } = require("googleapis");
const { getVisibilityAuth } = require("./visibility");

const GSC_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
const GA4_SCOPE = "https://www.googleapis.com/auth/analytics.readonly";

function gscClient() {
  return google.searchconsole({ version: "v1", auth: getVisibilityAuth([GSC_SCOPE]) });
}

function ga4Client() {
  return google.analyticsdata({ version: "v1beta", auth: getVisibilityAuth([GA4_SCOPE]) });
}

async function gscQuery(client, siteUrl, requestBody) {
  const { data } = await client.searchanalytics.query({ siteUrl, requestBody });
  return data.rows || [];
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

// One final day of Search Console web data for a property:
//   siteTotals  - the property total (no dimensions; includes anonymized queries)
//   pageRows    - per page totals (also include anonymized queries)
//   queryPageRows - query x page, paged with startRow until a short page or the cap
// Returns { siteTotals, pageRows, queryPageRows, pagesFetched, possiblyTruncated }.
async function fetchGscDay(siteUrl, { date, pageSize, rowCap }, client = gscClient()) {
  const base = { startDate: date, endDate: date, type: "web", dataState: "final" };
  const totals = await gscQuery(client, siteUrl, { ...base, rowLimit: 1 });
  const t = totals[0] || {};
  const siteTotals = { clicks: num(t.clicks), impressions: num(t.impressions), ctr: num(t.ctr), position: num(t.position) };

  const pages = await gscQuery(client, siteUrl, { ...base, dimensions: ["page"], rowLimit: rowCap });
  const pageRows = pages.map((r) => ({ page: (r.keys && r.keys[0]) || "", clicks: num(r.clicks), impressions: num(r.impressions), ctr: num(r.ctr), position: num(r.position) }));

  const queryPageRows = [];
  let startRow = 0;
  let pagesFetched = 0;
  let possiblyTruncated = false;
  for (;;) {
    const limit = Math.min(pageSize, rowCap - queryPageRows.length);
    if (limit <= 0) {
      possiblyTruncated = true;
      break;
    }
    const rows = await gscQuery(client, siteUrl, { ...base, dimensions: ["query", "page"], rowLimit: limit, startRow });
    pagesFetched++;
    for (const r of rows) {
      queryPageRows.push({ query: (r.keys && r.keys[0]) || "", page: (r.keys && r.keys[1]) || "", clicks: num(r.clicks), impressions: num(r.impressions), ctr: num(r.ctr), position: num(r.position) });
    }
    if (rows.length < limit) break;
    startRow += rows.length;
  }
  return { siteTotals, pageRows, queryPageRows, pagesFetched, possiblyTruncated, pageRowsPossiblyTruncated: pageRows.length >= rowCap };
}

// One final day of Search Console generative-AI data (AI Overviews, AI Mode)
// per page: scope "generativeAi" (API field, available since Dec 2026, data
// from 2026-05-18). No query breakdown and no position for this scope.
async function fetchGscGenerativeAiDay(siteUrl, { date, rowCap }, client = gscClient()) {
  const rows = await gscQuery(client, siteUrl, { startDate: date, endDate: date, type: "web", scope: "generativeAi", dataState: "final", dimensions: ["page"], rowLimit: rowCap });
  const pageRows = rows.map((r) => ({ page: (r.keys && r.keys[0]) || "", clicks: num(r.clicks), impressions: num(r.impressions), ctr: num(r.ctr) }));
  return { pageRows, possiblyTruncated: pageRows.length >= rowCap };
}

async function ga4Paged(client, property, requestBody, pageSize, rowCap) {
  const out = [];
  let offset = 0;
  for (;;) {
    const limit = Math.min(pageSize, rowCap - out.length);
    if (limit <= 0) return { rows: out, possiblyTruncated: true };
    const { data } = await client.properties.runReport({ property, requestBody: { ...requestBody, limit: String(limit), offset: String(offset) } });
    const rows = data.rows || [];
    out.push(...rows);
    const total = Number(data.rowCount || 0);
    if (rows.length < limit || out.length >= total) return { rows: out, possiblyTruncated: false };
    offset += rows.length;
  }
}

const dimVal = (row, i) => (row.dimensionValues && row.dimensionValues[i] && row.dimensionValues[i].value) || "";
const metVal = (row, i) => Number((row.metricValues && row.metricValues[i] && row.metricValues[i].value) || 0);

// One day of GA4 per landing page x default channel group x host name:
//   sessions, engagedSessions, keyEvents (all key events; "conversions" is
//   deprecated in the Data API) and generateLeadEvents (eventCount filtered to
//   the generate_lead event - works whether or not it is marked as a key event).
async function fetchGa4Day(propertyId, { date, pageSize, rowCap }, client = ga4Client()) {
  // hostName separates www from lp.hagarlushi.com when both report to one property
  const dims = [{ name: "landingPage" }, { name: "sessionDefaultChannelGroup" }, { name: "hostName" }];
  const dateRanges = [{ startDate: date, endDate: date }];
  const traffic = await ga4Paged(client, propertyId, { dateRanges, dimensions: dims, metrics: [{ name: "sessions" }, { name: "engagedSessions" }, { name: "keyEvents" }] }, pageSize, rowCap);
  const leads = await ga4Paged(
    client,
    propertyId,
    {
      dateRanges,
      dimensions: dims,
      metrics: [{ name: "eventCount" }],
      dimensionFilter: { filter: { fieldName: "eventName", stringFilter: { matchType: "EXACT", value: "generate_lead" } } }
    },
    pageSize,
    rowCap
  );
  return {
    trafficRows: traffic.rows.map((r) => ({ landingPage: dimVal(r, 0), channel: dimVal(r, 1), hostName: dimVal(r, 2), sessions: metVal(r, 0), engagedSessions: metVal(r, 1), keyEvents: metVal(r, 2) })),
    leadRows: leads.rows.map((r) => ({ landingPage: dimVal(r, 0), channel: dimVal(r, 1), hostName: dimVal(r, 2), generateLeadEvents: metVal(r, 0) })),
    possiblyTruncated: traffic.possiblyTruncated || leads.possiblyTruncated
  };
}

module.exports = { fetchGscDay, fetchGscGenerativeAiDay, fetchGa4Day };
