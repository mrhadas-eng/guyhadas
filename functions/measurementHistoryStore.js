// GuyHadas Visibility OS - M8a measurement foundations (store).
// docs/M8A_IMPLEMENTATION_NOTES.md. Builds an immutable, day-by-day history of
//   - Search Console web performance: site totals, per page, query x page
//     (gscDailyPages + gscDailyQueryPage) - closes issue #40;
//   - Search Console generative-AI performance per page (gscDailyGenAi);
//   - GA4 per landing page x channel: sessions, engaged sessions, key events
//     and generate_lead events (ga4DailyLandingPages).
//
// Principles (MASTER §34/§35, M8 design):
//   - explicit run only (an owner button); no schedule;
//   - every provider call goes through runGoverned: cache first, quotas,
//     circuit breaker, fail closed, ledger; Google APIs cost $0;
//   - a stored day is never fetched again and never rewritten (create-only);
//   - deterministic: the same API rows always produce the same stored doc;
//   - one source failing or being blocked never stops the others, and stops
//     only that source for this run (no hammering a failing API).

const admin = require("firebase-admin");
const { runGoverned } = require("./apiUsage");
const C = require("./measurementHistoryConfig");

const DAY_MS = 86400000;

const SOURCES = {
  gsc: { key: "gsc", operation: "searchConsoleDailyHistory", collection: "gscDailyPages", detailCollection: "gscDailyQueryPage", integration: "search_console", label: "Search Console" },
  genAi: { key: "genAi", operation: "searchConsoleDailyGenerativeAi", collection: "gscDailyGenAi", integration: "search_console", label: "Search Console (generative AI)", minDate: C.GENAI_START_DATE },
  ga4: { key: "ga4", operation: "ga4DailyLandingPage", collection: "ga4DailyLandingPages", integration: "ga4", label: "GA4" }
};

// --- pure helpers (exported for tests) -------------------------------------

const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const dateMs = (d) => Date.parse(`${d}T00:00:00Z`);

// The stored window: WINDOW_DAYS days ending LAG_DAYS ago (UTC dates).
function historyWindow(nowMs, cfg = C) {
  const endMs = dateMs(ymd(nowMs)) - cfg.LAG_DAYS * DAY_MS;
  const dates = [];
  for (let i = 0; i < cfg.WINDOW_DAYS; i++) dates.push(ymd(endMs - i * DAY_MS));
  return { startDate: dates[dates.length - 1], endDate: dates[0], dates }; // dates newest first
}

// Missing days for one source, newest first, at most MAX_DAYS_PER_RUN.
function selectDays({ window, storedDates, minDate = null, cfg = C }) {
  const stored = new Set(storedDates);
  const eligible = window.dates.filter((d) => !minDate || d >= minDate);
  const missing = eligible.filter((d) => !stored.has(d));
  return { eligible: eligible.length, alreadyStored: eligible.length - missing.length, toFetch: missing.slice(0, cfg.MAX_DAYS_PER_RUN), remainingAfterRun: Math.max(0, missing.length - cfg.MAX_DAYS_PER_RUN) };
}

const isRecent = (date, nowMs, cfg = C) => dateMs(date) > dateMs(ymd(nowMs)) - cfg.RECENT_EMPTY_GRACE_DAYS * DAY_MS;

const round = (v, n) => {
  const f = 10 ** n;
  return Math.round((Number(v) || 0) * f) / f;
};

// A page URL or GA4 landing page -> a comparable path ("/אדריכלות", "/").
function pagePath(value) {
  if (!value) return "";
  let p = String(value);
  if (/^https?:\/\//i.test(p)) {
    try {
      p = new URL(p).pathname;
    } catch {
      return p;
    }
  }
  if (!p.startsWith("/")) return p; // "(not set)" and similar stay as they are
  try {
    p = decodeURIComponent(p);
  } catch {
    /* keep the raw path */
  }
  p = p.split("?")[0].split("#")[0];
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p || "/";
}

// Host + path: the key that joins Search Console pages and GA4 landing pages
// ("www.hagarlushi.com/אדריכלות"). GA4 landing pages carry no host, so the
// GA4 report adds the hostName dimension.
function pageKey(urlOrPath, hostName = "") {
  let host = String(hostName || "").toLowerCase();
  if (/^https?:\/\//i.test(String(urlOrPath || ""))) {
    try {
      host = new URL(urlOrPath).hostname.toLowerCase();
    } catch {
      /* keep the given host */
    }
  }
  return `${host}${pagePath(urlOrPath)}`;
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byMetrics = (a, b) => b.impressions - a.impressions || b.clicks - a.clicks;
const jsonBytes = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");

// Keep rows (already in priority order) under the per-day byte budget.
function trimToBytes(rows, maxBytes) {
  if (jsonBytes(rows) <= maxBytes) return { rows, trimmed: false };
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonBytes(rows.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return { rows: rows.slice(0, lo), trimmed: true };
}

// Raw GSC day -> the compact, deterministic shape stored in the ledger and
// in Firestore. Query x page rows use a page dictionary and short keys.
function compactGscDay(raw, cfg = C) {
  const pageRows = raw.pageRows
    .map((r) => ({ page: r.page, path: pagePath(r.page), pageKey: pageKey(r.page), clicks: r.clicks, impressions: r.impressions, ctr: round(r.ctr, 4), position: round(r.position, 2) }))
    .sort((a, b) => byMetrics(a, b) || cmp(a.page, b.page));
  const dict = [...new Set(raw.queryPageRows.map((r) => r.page))].sort(cmp);
  const index = new Map(dict.map((p, i) => [p, i]));
  const sorted = raw.queryPageRows
    .map((r) => ({ q: r.query, p: index.get(r.page), c: r.clicks, i: r.impressions, pos: round(r.position, 2) }))
    .sort((a, b) => b.i - a.i || b.c - a.c || cmp(a.q, b.q) || a.p - b.p);
  const { rows, trimmed } = trimToBytes(sorted, cfg.MAX_DAY_ROW_BYTES);
  const s = raw.siteTotals || {};
  return {
    siteTotals: { clicks: s.clicks || 0, impressions: s.impressions || 0, ctr: round(s.ctr, 4), position: round(s.position, 2) },
    pages: pageRows,
    queryPageDict: dict,
    queryPageRows: rows,
    queryPageRowsFetched: raw.queryPageRows.length,
    apiPagesFetched: raw.pagesFetched || 0,
    possiblyTruncated: !!raw.possiblyTruncated || !!raw.pageRowsPossiblyTruncated || trimmed,
    trimmedForSize: trimmed
  };
}

function compactGenAiDay(raw) {
  const pages = raw.pageRows
    .map((r) => ({ page: r.page, path: pagePath(r.page), pageKey: pageKey(r.page), clicks: r.clicks, impressions: r.impressions, ctr: round(r.ctr, 4) }))
    .sort((a, b) => byMetrics(a, b) || cmp(a.page, b.page));
  const totals = pages.reduce((t, p) => ({ clicks: t.clicks + p.clicks, impressions: t.impressions + p.impressions }), { clicks: 0, impressions: 0 });
  return { pages, totals, possiblyTruncated: !!raw.possiblyTruncated };
}

const isOrganic = (channel) => /organic search/i.test(channel || "");

function compactGa4Day(raw, cfg = C) {
  const merged = new Map();
  const keyOf = (r) => `${r.hostName || ""}\u0000${r.landingPage}\u0000${r.channel}`;
  const get = (r) => {
    const k = keyOf(r);
    if (!merged.has(k)) merged.set(k, { landingPage: r.landingPage, hostName: r.hostName || "", path: pagePath(r.landingPage), pageKey: pageKey(r.landingPage, r.hostName), channel: r.channel, sessions: 0, engagedSessions: 0, keyEvents: 0, generateLeadEvents: 0 });
    return merged.get(k);
  };
  for (const r of raw.trafficRows) Object.assign(get(r), { sessions: r.sessions, engagedSessions: r.engagedSessions, keyEvents: r.keyEvents });
  for (const r of raw.leadRows) get(r).generateLeadEvents = r.generateLeadEvents;
  const sorted = [...merged.values()].sort((a, b) => b.sessions - a.sessions || b.generateLeadEvents - a.generateLeadEvents || cmp(a.pageKey, b.pageKey) || cmp(a.channel, b.channel));
  const { rows, trimmed } = trimToBytes(sorted, cfg.MAX_DAY_ROW_BYTES);
  const totals = { sessions: 0, engagedSessions: 0, keyEvents: 0, generateLeadEvents: 0, organicSessions: 0, organicGenerateLeadEvents: 0 };
  for (const r of sorted) {
    totals.sessions += r.sessions;
    totals.engagedSessions += r.engagedSessions;
    totals.keyEvents += r.keyEvents;
    totals.generateLeadEvents += r.generateLeadEvents;
    if (isOrganic(r.channel)) {
      totals.organicSessions += r.sessions;
      totals.organicGenerateLeadEvents += r.generateLeadEvents;
    }
  }
  return { rows, totals, possiblyTruncated: !!raw.possiblyTruncated || trimmed, trimmedForSize: trimmed };
}

const isEmptyResult = (key, r) =>
  key === "gsc" ? !r.pages.length && !r.queryPageRows.length && !r.siteTotals.impressions : key === "genAi" ? !r.pages.length : !r.rows.length;

// --- Firestore --------------------------------------------------------------

function isAlreadyExists(err) {
  return err && (err.code === 6 || err.code === "already-exists" || /ALREADY_EXISTS|already exists/i.test(err.message || ""));
}

// create-only: true when written, false when the day already existed.
async function createOnce(ref, data) {
  try {
    await ref.create(data);
    return true;
  } catch (err) {
    if (isAlreadyExists(err)) return false;
    throw err;
  }
}

async function storedDates(db, collection, businessId) {
  const snap = await db.collection(collection).where("businessId", "==", businessId).get();
  return snap.docs.map((d) => d.data().date).filter(Boolean);
}

async function acquireLock(db, businessId, nowMs, owner) {
  const ref = db.collection("measurementHistoryLocks").doc(businessId);
  const lock = { businessId, owner, acquiredAtMs: nowMs, leaseExpiresAtMs: nowMs + C.LOCK_LEASE_MS };
  if (await createOnce(ref, lock)) return { ok: true, ref };
  const snap = await ref.get();
  const held = snap.exists ? snap.data() : null;
  if (held && held.leaseExpiresAtMs > nowMs) return { ok: false, held };
  await ref.set({ ...lock, tookOverFrom: held ? held.owner : null });
  const check = await ref.get();
  if (!check.exists || check.data().owner !== owner) return { ok: false };
  return { ok: true, ref };
}

async function releaseLock(ref, owner) {
  try {
    const snap = await ref.get();
    if (snap.exists && snap.data().owner === owner) await ref.delete();
  } catch (err) {
    console.error("measurementHistoryLocks release failed:", err.message);
  }
}

// --- one source -------------------------------------------------------------

function governedInput(source, target, date, nowMs) {
  // A recent day's cache identity changes daily, so an empty (not yet final)
  // answer is asked again on a later day instead of being reused forever.
  const freshnessKey = isRecent(date, nowMs) ? ymd(nowMs) : null;
  if (source.key === "gsc") return { siteUrl: target, date, type: "web", dataState: "final", pageSize: C.GSC_PAGE_SIZE, rowCap: C.GSC_ROW_CAP, schemaVersion: C.SCHEMA_VERSION, freshnessKey };
  if (source.key === "genAi") return { siteUrl: target, date, type: "web", scope: "generativeAi", dataState: "final", rowCap: C.GSC_ROW_CAP, schemaVersion: C.SCHEMA_VERSION, freshnessKey };
  return { propertyId: target, date, pageSize: C.GA4_PAGE_SIZE, rowCap: C.GA4_ROW_CAP, schemaVersion: C.SCHEMA_VERSION, freshnessKey };
}

async function executeSource(source, adapter, inp) {
  if (source.key === "gsc") {
    const raw = await adapter.fetchGscDay(inp.siteUrl, { date: inp.date, pageSize: inp.pageSize, rowCap: inp.rowCap });
    const result = compactGscDay(raw);
    return { result, usage: { recordsRequested: inp.rowCap, recordsReturned: raw.queryPageRows.length, actualCostUsd: 0 } };
  }
  if (source.key === "genAi") {
    const raw = await adapter.fetchGscGenerativeAiDay(inp.siteUrl, { date: inp.date, rowCap: inp.rowCap });
    return { result: compactGenAiDay(raw), usage: { recordsRequested: inp.rowCap, recordsReturned: raw.pageRows.length, actualCostUsd: 0 } };
  }
  const raw = await adapter.fetchGa4Day(inp.propertyId, { date: inp.date, pageSize: inp.pageSize, rowCap: inp.rowCap });
  return { result: compactGa4Day(raw), usage: { recordsRequested: inp.rowCap, recordsReturned: raw.trafficRows.length + raw.leadRows.length, actualCostUsd: 0 } };
}

async function writeDay(db, source, { businessId, date, target, result, governed, nowMs, runId }) {
  const common = { businessId, date, schemaVersion: C.SCHEMA_VERSION, basis: "observed", immutable: true, runId, inputHash: governed.inputHash, ledgerDecision: governed.decision, cacheHit: !!governed.cacheHit, createdAtMs: nowMs, noData: isEmptyResult(source.key, result) };
  const id = `${businessId}_${date}`;
  if (source.key === "gsc") {
    // Detail first: the summary doc is the "this day is stored" marker.
    await createOnce(db.collection(source.detailCollection).doc(id), {
      ...common, siteUrl: target, dataState: "final", pages: result.queryPageDict, rows: result.queryPageRows, rowCount: result.queryPageRows.length, rowsFetched: result.queryPageRowsFetched, apiPagesFetched: result.apiPagesFetched, possiblyTruncated: result.possiblyTruncated, trimmedForSize: result.trimmedForSize
    });
    return createOnce(db.collection(source.collection).doc(id), {
      ...common, siteUrl: target, dataState: "final", siteTotals: result.siteTotals, pages: result.pages, pageCount: result.pages.length, queryPageRowCount: result.queryPageRows.length, possiblyTruncated: result.possiblyTruncated
    });
  }
  if (source.key === "genAi") {
    return createOnce(db.collection(source.collection).doc(id), { ...common, siteUrl: target, scope: "generativeAi", dataState: "final", pages: result.pages, totals: result.totals, possiblyTruncated: result.possiblyTruncated });
  }
  return createOnce(db.collection(source.collection).doc(id), { ...common, propertyId: target, rows: result.rows, totals: result.totals, possiblyTruncated: result.possiblyTruncated, trimmedForSize: result.trimmedForSize });
}

async function syncSource({ db, source, businessId, integration, window, adapter, nowMs, runId }) {
  const base = { source: source.key, label: source.label, operation: `google.${source.operation}` };
  if (!integration || integration.status !== "connected" || !integration.propertyId) {
    return { ...base, status: "not_available", reason: `${source.label} is not connected for this business`, providerCalls: 0, cacheHits: 0, stored: 0 };
  }
  const target = integration.propertyId;
  let dates;
  try {
    dates = await storedDates(db, source.collection, businessId);
  } catch (err) {
    return { ...base, status: "failed", reason: `stored days could not be read (${err.message}); nothing was fetched`, providerCalls: 0, cacheHits: 0, stored: 0 };
  }
  const plan = selectDays({ window, storedDates: dates, minDate: source.minDate || null });
  const out = { ...base, status: "complete", eligibleDays: plan.eligible, alreadyStored: plan.alreadyStored, requested: plan.toFetch.length, remainingAfterRun: plan.remainingAfterRun, providerCalls: 0, cacheHits: 0, stored: 0, skippedNotFinal: 0, noDataDays: 0, truncatedDays: [], stoppedAt: null, reason: null, blockedReason: null };
  for (const date of plan.toFetch) {
    let governed;
    try {
      governed = await runGoverned({
        provider: "google",
        operation: source.operation,
        businessId,
        input: governedInput(source, target, date, nowMs),
        model: null,
        analysisVersion: C.SCHEMA_VERSION,
        reason: "owner_requested_measurement_history",
        nowMs,
        execute: (inp) => executeSource(source, adapter, inp)
      });
    } catch (err) {
      if (err.providerCalled) out.providerCalls++;
      Object.assign(out, { status: "stopped", stoppedAt: date, reason: `${source.label} request failed: ${err.message}` });
      break;
    }
    if (!governed.ok) {
      Object.assign(out, { status: "stopped", stoppedAt: date, reason: governed.blocked.message, blockedReason: governed.blocked.reason });
      break;
    }
    if (governed.providerCalled) out.providerCalls++;
    if (governed.cacheHit) out.cacheHits++;
    const result = governed.result;
    if (isEmptyResult(source.key, result) && isRecent(date, nowMs)) {
      out.skippedNotFinal++;
      continue;
    }
    if (isEmptyResult(source.key, result)) out.noDataDays++;
    if (result.possiblyTruncated) out.truncatedDays.push(date);
    try {
      if (await writeDay(db, source, { businessId, date, target, result, governed, nowMs, runId })) out.stored++;
    } catch (err) {
      Object.assign(out, { status: "stopped", stoppedAt: date, reason: `could not store ${date}: ${err.message}` });
      break;
    }
  }
  out.remainingAfterRun += plan.toFetch.length - out.stored; // not-final and unreached days stay missing
  if (out.status === "complete" && out.remainingAfterRun > 0) out.status = "partial";
  return out;
}

// --- the run ----------------------------------------------------------------

async function loadIntegrations(db, businessId) {
  const [gsc, ga4] = await Promise.all([db.collection("integrations").doc(`${businessId}_search_console`).get(), db.collection("integrations").doc(`${businessId}_ga4`).get()]);
  return { search_console: gsc.exists ? gsc.data() : null, ga4: ga4.exists ? ga4.data() : null };
}

async function syncMeasurementHistory({ businessId, requestedBy = null, deps }) {
  if (!businessId) throw new Error("businessId is required");
  const db = admin.firestore();
  const nowMs = deps.nowMs || Date.now();
  const owner = `${requestedBy || "owner"}:${nowMs}:${Math.random().toString(36).slice(2, 8)}`;
  const lock = await acquireLock(db, businessId, nowMs, owner);
  if (!lock.ok) return { status: "already_running", sources: [] };
  try {
    const window = historyWindow(nowMs);
    const integrations = await loadIntegrations(db, businessId);
    const runRef = db.collection("measurementHistoryRuns").doc(`${businessId}_${nowMs}`);
    const runId = runRef.id;
    const sources = [];
    for (const source of Object.values(SOURCES)) {
      sources.push(await syncSource({ db, source, businessId, integration: integrations[source.integration], window, adapter: deps.adapter, nowMs, runId }));
    }
    const run = {
      businessId,
      runId,
      requestedBy,
      startedAtMs: nowMs,
      completedAtMs: deps.clock ? deps.clock() : Date.now(),
      window: { startDate: window.startDate, endDate: window.endDate, lagDays: C.LAG_DAYS, days: C.WINDOW_DAYS },
      sources,
      providerCalls: sources.reduce((a, s) => a + (s.providerCalls || 0), 0),
      costUsd: 0
    };
    await runRef.set(run);
    return { status: "done", ...run };
  } finally {
    await releaseLock(lock.ref, owner);
  }
}

module.exports = {
  SOURCES,
  historyWindow,
  selectDays,
  pagePath,
  pageKey,
  compactGscDay,
  compactGenAiDay,
  compactGa4Day,
  trimToBytes,
  isRecent,
  createOnce,
  syncMeasurementHistory
};
