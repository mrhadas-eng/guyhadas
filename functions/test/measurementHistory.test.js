// M8a measurement foundations tests (docs/M8A_IMPLEMENTATION_NOTES.md).
// Index-enforcing in-memory Firestore + a counting fake Google adapter - no
// network, no provider calls. Run with: node functions/test/measurementHistory.test.js

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { createFakeFirestore, loadWithFake } = require("./helpers/fakeFirestore");

const STORE = path.join(__dirname, "..", "measurementHistoryStore.js");
const C = require("../measurementHistoryConfig");
const BIZ = "hagar";
const SITE = "https://www.hagarlushi.com/";
const GA4 = "properties/123456";
const NOW = Date.UTC(2026, 5, 1, 9, 0, 0); // 2026-06-01: the window crosses the 2026-05-18 genAI start
const O = "https://www.hagarlushi.com";

// Deterministic fake Google data. queryPageRows(date) rows per day.
function fakeAdapter({ qpRows = 2500, failGa4 = false, empty = () => false } = {}) {
  const calls = { gsc: [], gscPages: 0, genAi: [], ga4: [] };
  const seedOf = (date) => Number(date.slice(8, 10));
  return {
    calls,
    async fetchGscDay(siteUrl, { date, pageSize, rowCap }) {
      calls.gsc.push({ siteUrl, date, pageSize, rowCap });
      if (empty(date)) return { siteTotals: {}, pageRows: [], queryPageRows: [], pagesFetched: 1, possiblyTruncated: false };
      const s = seedOf(date);
      // simulate the adapter's paging contract over a fixed result set
      const all = [];
      for (let i = 0; i < qpRows; i++) all.push({ query: `שאילתה ${i}`, page: `${O}/${i % 3 === 0 ? "" : encodeURIComponent("אדריכלות")}`, clicks: i % 7, impressions: 10 + ((i * s) % 50), ctr: 0.0123456, position: 7.4567 });
      const out = [];
      let pagesFetched = 0;
      let truncated = false;
      while (out.length < all.length) {
        const limit = Math.min(pageSize, rowCap - out.length);
        if (limit <= 0) {
          truncated = true;
          break;
        }
        out.push(...all.slice(out.length, out.length + limit));
        pagesFetched++;
        calls.gscPages++;
      }
      return {
        siteTotals: { clicks: 40 + s, impressions: 1000 + s, ctr: 0.04, position: 12.345 },
        pageRows: [
          { page: `${O}/`, clicks: 30, impressions: 600 + s, ctr: 0.05, position: 9.1 },
          { page: `${O}/${encodeURIComponent("אדריכלות")}/`, clicks: 10 + s, impressions: 400, ctr: 0.025, position: 14.2 }
        ],
        queryPageRows: out,
        pagesFetched,
        possiblyTruncated: truncated
      };
    },
    async fetchGscGenerativeAiDay(siteUrl, { date }) {
      calls.genAi.push(date);
      return { pageRows: [{ page: `${O}/`, clicks: 2, impressions: 80 + seedOf(date), ctr: 0.025 }], possiblyTruncated: false };
    },
    async fetchGa4Day(propertyId, { date }) {
      calls.ga4.push(date);
      if (failGa4) throw new Error("Google Analytics Data API has not been used in project");
      return {
        trafficRows: [
          { landingPage: "/", channel: "Organic Search", hostName: "www.hagarlushi.com", sessions: 20, engagedSessions: 12, keyEvents: 2 },
          { landingPage: "/אדריכלות", channel: "Direct", hostName: "www.hagarlushi.com", sessions: 5, engagedSessions: 3, keyEvents: 0 },
          { landingPage: "/אדריכלות", channel: "Organic Search", hostName: "www.hagarlushi.com", sessions: 8, engagedSessions: 6, keyEvents: 1 },
          { landingPage: "/", channel: "Paid Search", hostName: "lp.hagarlushi.com", sessions: 4, engagedSessions: 2, keyEvents: 1 }
        ],
        leadRows: [
          { landingPage: "/", channel: "Organic Search", hostName: "www.hagarlushi.com", generateLeadEvents: 1 },
          { landingPage: "/אדריכלות", channel: "Organic Search", hostName: "www.hagarlushi.com", generateLeadEvents: 1 },
          { landingPage: "/", channel: "Paid Search", hostName: "lp.hagarlushi.com", generateLeadEvents: 1 }
        ],
        possiblyTruncated: false
      };
    }
  };
}

async function setup({ gsc = true, ga4 = true, indexes, adapterOpts } = {}) {
  const fake = createFakeFirestore(indexes ? { indexes } : {});
  const store = loadWithFake(fake, STORE);
  const db = fake.admin.firestore();
  if (gsc) await db.collection("integrations").doc(`${BIZ}_search_console`).set({ status: "connected", propertyId: SITE });
  if (ga4) await db.collection("integrations").doc(`${BIZ}_ga4`).set({ status: "connected", propertyId: GA4 });
  const adapter = fakeAdapter(adapterOpts);
  const run = (nowMs = NOW) => store.syncMeasurementHistory({ businessId: BIZ, requestedBy: "owner@test", deps: { adapter, nowMs, clock: () => nowMs } });
  return { fake, store, db, adapter, run };
}

const src = (r, key) => r.sources.find((s) => s.source === key);

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(`PASS ${name}`);
  } catch (err) {
    results.push(`FAIL ${name}: ${err.stack || err.message}`);
  }
}

(async () => {
  const store = require(STORE);

  await test("window: 120 days ending 4 days ago, newest first; day selection skips stored days and caps at 30", async () => {
    const w = store.historyWindow(NOW);
    assert.strictEqual(w.endDate, "2026-05-28");
    assert.strictEqual(w.dates.length, C.WINDOW_DAYS);
    assert.strictEqual(w.dates[0], "2026-05-28");
    assert.strictEqual(w.startDate, "2026-01-29");
    const sel = store.selectDays({ window: w, storedDates: ["2026-05-28", "2026-05-26"] });
    assert.strictEqual(sel.toFetch.length, C.MAX_DAYS_PER_RUN);
    assert.strictEqual(sel.toFetch[0], "2026-05-27");
    assert.ok(!sel.toFetch.includes("2026-05-26"));
    assert.strictEqual(sel.alreadyStored, 2);
    assert.strictEqual(sel.remainingAfterRun, 120 - 2 - 30);
    const g = store.selectDays({ window: w, storedDates: [], minDate: C.GENAI_START_DATE });
    assert.strictEqual(g.eligible, 11, "generative-AI data starts 2026-05-18");
    assert.ok(g.toFetch.every((d) => d >= "2026-05-18"));
  });

  await test("page paths: GSC URLs and GA4 landing pages meet on the same decoded path", async () => {
    assert.strictEqual(store.pagePath(`${O}/${encodeURIComponent("אדריכלות")}/`), "/אדריכלות");
    assert.strictEqual(store.pagePath("/אדריכלות"), "/אדריכלות");
    assert.strictEqual(store.pagePath(`${O}/`), "/");
    assert.strictEqual(store.pagePath(`${O}/a?x=1`), "/a");
    assert.strictEqual(store.pagePath("(not set)"), "(not set)");
    assert.strictEqual(store.pageKey(`${O}/${encodeURIComponent("אדריכלות")}/`), "www.hagarlushi.com/אדריכלות");
    assert.strictEqual(store.pageKey("/אדריכלות", "WWW.hagarlushi.com"), "www.hagarlushi.com/אדריכלות");
  });

  await test("first run stores 30 days per source through the governor at $0, with GSC paging", async () => {
    const t = await setup();
    const r = await t.run();
    assert.strictEqual(r.status, "done");
    assert.strictEqual(src(r, "gsc").stored, 30);
    assert.strictEqual(src(r, "ga4").stored, 30);
    assert.strictEqual(src(r, "genAi").stored, 11, "only days from 2026-05-18");
    assert.ok(t.adapter.calls.genAi.every((d) => d >= "2026-05-18"));
    assert.strictEqual(src(r, "gsc").status, "partial");
    assert.strictEqual(src(r, "genAi").status, "complete");
    assert.strictEqual(t.adapter.calls.gsc.length, 30);
    assert.strictEqual(t.adapter.calls.gscPages, 30 * 3, "2,500 rows in pages of 1,000");
    assert.strictEqual(t.fake.rows("gscDailyPages").length, 30);
    assert.strictEqual(t.fake.rows("gscDailyQueryPage").length, 30);
    const ledger = t.fake.rows("apiUsage").filter((u) => u.status === "success");
    assert.strictEqual(ledger.length, 30 + 30 + 11);
    assert.ok(ledger.every((u) => u.provider === "google" && u.actualCostUsd === 0 && u.providerCalled === true));
    assert.deepStrictEqual([...new Set(ledger.map((u) => u.operation))].sort(), ["ga4DailyLandingPage", "searchConsoleDailyGenerativeAi", "searchConsoleDailyHistory"]);
    assert.strictEqual(r.costUsd, 0);
    assert.strictEqual(t.fake.rows("measurementHistoryRuns").length, 1);
    assert.strictEqual(t.fake.rows("measurementHistoryLocks").length, 0, "lock released");
  });

  await test("stored day shape: compact query x page rows, page totals, AI per page, GA4 leads per landing page", async () => {
    const t = await setup();
    await t.run();
    const id = `${BIZ}_2026-05-28`;
    const day = t.fake.rows("gscDailyPages").find((d) => d.id === id);
    assert.strictEqual(day.date, "2026-05-28");
    assert.strictEqual(day.immutable, true);
    assert.strictEqual(day.siteTotals.impressions, 1028);
    assert.deepStrictEqual(day.pages.map((p) => p.path), ["/", "/אדריכלות"]);
    assert.strictEqual(day.queryPageRowCount, 2500);
    const qp = t.fake.rows("gscDailyQueryPage").find((d) => d.id === id);
    assert.strictEqual(qp.rows.length, 2500);
    assert.strictEqual(qp.apiPagesFetched, 3);
    assert.ok(qp.rows.every((r) => typeof r.q === "string" && typeof qp.pages[r.p] === "string"));
    assert.strictEqual(qp.rows[0].pos, 7.46, "position rounded");
    const ai = t.fake.rows("gscDailyGenAi").find((d) => d.id === id);
    assert.strictEqual(ai.scope, "generativeAi");
    assert.deepStrictEqual(ai.totals, { clicks: 2, impressions: 108 });
    const ga = t.fake.rows("ga4DailyLandingPages").find((d) => d.id === id);
    assert.deepStrictEqual(ga.totals, { sessions: 37, engagedSessions: 23, keyEvents: 4, generateLeadEvents: 3, organicSessions: 28, organicGenerateLeadEvents: 2 });
    const arch = ga.rows.find((x) => x.pageKey === "www.hagarlushi.com/אדריכלות" && x.channel === "Organic Search");
    assert.ok(arch, "GA4 landing page keyed by host + path");
    assert.strictEqual(day.pages[1].pageKey, "www.hagarlushi.com/אדריכלות", "the same key as the Search Console page");
    assert.strictEqual(ga.rows.find((x) => x.pageKey === "lp.hagarlushi.com/").generateLeadEvents, 1, "lp home kept apart from www home");
    assert.strictEqual(arch.generateLeadEvents, 1);
    assert.strictEqual(ga.rows.find((x) => x.channel === "Direct").generateLeadEvents, 0);
  });

  await test("a stored day is never fetched again; a full window makes no governed call at all", async () => {
    const t = await setup();
    await t.run();
    const before = JSON.stringify(t.fake.rows("gscDailyPages"));
    const r2 = await t.run();
    assert.ok(!t.adapter.calls.gsc.slice(30).some((c) => t.adapter.calls.gsc.slice(0, 30).map((x) => x.date).includes(c.date)), "no day twice");
    assert.strictEqual(src(r2, "gsc").stored, 30);
    assert.strictEqual(src(r2, "genAi").requested, 0);
    assert.strictEqual(JSON.stringify(t.fake.rows("gscDailyPages").slice(0, 30)), before, "earlier days untouched");
    await t.run();
    await t.run();
    const ledgerBefore = t.fake.rows("apiUsage").length;
    const callsBefore = t.adapter.calls.gsc.length;
    const r5 = await t.run();
    assert.strictEqual(t.fake.rows("gscDailyPages").length, 120);
    assert.strictEqual(src(r5, "gsc").status, "complete");
    assert.strictEqual(src(r5, "gsc").requested, 0);
    assert.strictEqual(t.adapter.calls.gsc.length, callsBefore);
    assert.strictEqual(t.fake.rows("apiUsage").length, ledgerBefore, "nothing to do = not even a cache lookup");
  });

  await test("a day lost after its ledger row is rebuilt from the cache at $0, identically", async () => {
    const t = await setup();
    await t.run();
    const pages = t.fake.rows("gscDailyPages");
    const lost = pages.find((d) => d.date === "2026-05-20");
    const detail = t.fake.rows("gscDailyQueryPage").find((d) => d.date === "2026-05-20");
    await t.db.collection("gscDailyPages").doc(lost.id).delete(); // detail stays: simulates a crash between the two writes
    const calls = t.adapter.calls.gsc.length;
    const r = await t.run();
    assert.strictEqual(t.adapter.calls.gsc.filter((c) => c.date === "2026-05-20").length, 1, "provider not called again for that day");
    assert.ok(t.adapter.calls.gsc.length > calls, "other missing days still fetched");
    assert.ok(t.fake.rows("apiUsage").some((u) => u.status === "cache_hit" && u.operation === "searchConsoleDailyHistory"));
    const rebuilt = t.fake.rows("gscDailyPages").find((d) => d.date === "2026-05-20");
    for (const k of ["siteTotals", "pages", "queryPageRowCount", "inputHash"]) assert.deepStrictEqual(rebuilt[k], lost[k], k);
    assert.strictEqual(rebuilt.cacheHit, true);
    assert.strictEqual(JSON.stringify(t.fake.rows("gscDailyQueryPage").find((d) => d.date === "2026-05-20")), JSON.stringify(detail), "detail not overwritten");
    assert.strictEqual(src(r, "gsc").cacheHits, 1);
  });

  await test("immutability: createOnce never overwrites", async () => {
    const t = await setup();
    const ref = t.db.collection("gscDailyPages").doc("x");
    assert.strictEqual(await t.store.createOnce(ref, { a: 1 }), true);
    assert.strictEqual(await t.store.createOnce(ref, { a: 2 }), false);
    assert.strictEqual(t.fake.rows("gscDailyPages")[0].a, 1);
  });

  await test("deterministic: the same API data stores byte-identical days", async () => {
    const a = await setup();
    const b = await setup();
    await a.run();
    await b.run();
    for (const c of ["gscDailyPages", "gscDailyQueryPage", "gscDailyGenAi", "ga4DailyLandingPages"]) assert.strictEqual(JSON.stringify(a.fake.rows(c)), JSON.stringify(b.fake.rows(c)), c);
  });

  await test("fail closed: no cache index -> no provider call, nothing stored, other sources unaffected only by their own checks", async () => {
    const real = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "firestore.indexes.json"), "utf8")).indexes;
    const t = await setup({ indexes: real.filter((idx) => !(idx.collectionGroup === "apiUsage" && idx.fields.some((f) => f.fieldPath === "inputHash"))) });
    const r = await t.run();
    for (const s of r.sources) {
      assert.strictEqual(s.status, "stopped");
      assert.strictEqual(s.blockedReason, "blocked_cache_unavailable");
      assert.strictEqual(s.stored, 0);
    }
    assert.strictEqual(t.adapter.calls.gsc.length + t.adapter.calls.genAi.length + t.adapter.calls.ga4.length, 0);
  });

  await test("quota: a blocked source stops at once and the other sources continue", async () => {
    const t = await setup();
    for (let i = 0; i < 150; i++) t.fake.seed("apiUsage", { provider: "google", operation: "ga4DailyLandingPage", businessId: BIZ, status: "success", providerCalled: true, inputHash: `x${i}`, retrievedAtMs: NOW - 1000 });
    const r = await t.run();
    assert.strictEqual(src(r, "ga4").blockedReason, "blocked_by_quota");
    assert.strictEqual(t.adapter.calls.ga4.length, 0);
    assert.strictEqual(src(r, "gsc").stored, 30);
    assert.strictEqual(t.fake.rows("apiUsage").filter((u) => u.status === "blocked_by_quota").length, 1, "one blocked attempt, not 30");
  });

  await test("provider error: the failing source stops after one call; others are stored", async () => {
    const t = await setup({ adapterOpts: { failGa4: true } });
    const r = await t.run();
    assert.strictEqual(t.adapter.calls.ga4.length, 1);
    assert.strictEqual(src(r, "ga4").status, "stopped");
    assert.match(src(r, "ga4").reason, /Data API/);
    assert.strictEqual(src(r, "ga4").providerCalls, 1);
    assert.strictEqual(t.fake.rows("ga4DailyLandingPages").length, 0);
    assert.strictEqual(src(r, "gsc").stored, 30);
  });

  await test("not connected: source not_available, no calls", async () => {
    const t = await setup({ ga4: false });
    const r = await t.run();
    assert.strictEqual(src(r, "ga4").status, "not_available");
    assert.strictEqual(t.adapter.calls.ga4.length, 0);
    assert.strictEqual(src(r, "gsc").stored, 30);
  });

  await test("truncation: row cap and byte budget are flagged, never silent", async () => {
    const t = await setup({ adapterOpts: { qpRows: C.GSC_ROW_CAP + 10 } });
    await t.run();
    const qp = t.fake.rows("gscDailyQueryPage")[0];
    assert.strictEqual(qp.rows.length, C.GSC_ROW_CAP);
    assert.strictEqual(qp.possiblyTruncated, true);
    assert.strictEqual(t.fake.rows("gscDailyPages")[0].possiblyTruncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(qp.rows)) <= C.MAX_DAY_ROW_BYTES);
    const big = Array.from({ length: 2000 }, (_, i) => ({ q: "x".repeat(500), i }));
    const trimmed = store.trimToBytes(big, 100 * 1024);
    assert.strictEqual(trimmed.trimmed, true);
    assert.ok(Buffer.byteLength(JSON.stringify(trimmed.rows)) <= 100 * 1024);
    assert.ok(trimmed.rows.length > 150);
  });

  await test("recent empty day is not stored and is asked again on a later day", async () => {
    const t = await setup({ adapterOpts: { empty: (d) => d === "2026-05-28" } });
    const r = await t.run();
    assert.strictEqual(src(r, "gsc").skippedNotFinal, 1);
    assert.ok(!t.fake.rows("gscDailyPages").some((d) => d.date === "2026-05-28"));
    const ledger = t.fake.rows("apiUsage").filter((u) => u.operation === "searchConsoleDailyHistory" && u.status === "success");
    await t.run(NOW + 86400000);
    assert.strictEqual(t.adapter.calls.gsc.filter((c) => c.date === "2026-05-28").length, 2, "a new day = a new cache identity for a recent day");
    assert.ok(ledger.length > 0);
  });

  await test("an old empty day is stored as noData (no data that day)", async () => {
    const t = await setup({ adapterOpts: { empty: (d) => d === "2026-05-10" } });
    await t.run();
    const d = t.fake.rows("gscDailyPages").find((x) => x.date === "2026-05-10");
    assert.strictEqual(d.noData, true);
  });

  await test("lock: a second run while one holds the lease does nothing", async () => {
    const t = await setup();
    await t.db.collection("measurementHistoryLocks").doc(BIZ).set({ businessId: BIZ, owner: "other", leaseExpiresAtMs: NOW + 60000 });
    const r = await t.run();
    assert.strictEqual(r.status, "already_running");
    assert.strictEqual(t.adapter.calls.gsc.length, 0);
    await t.db.collection("measurementHistoryLocks").doc(BIZ).set({ businessId: BIZ, owner: "other", leaseExpiresAtMs: NOW - 1 });
    const r2 = await t.run();
    assert.strictEqual(r2.status, "done", "an expired lease is taken over");
  });

  await test("quota counting reads a projection, never the cached day payloads", async () => {
    const t = await setup();
    await t.run();
    const sums = t.fake.queryLog.filter((q) => q.collection === "apiUsage" && q.filters.includes("retrievedAtMs>="));
    assert.ok(sums.length > 0);
    assert.ok(sums.every((q) => Array.isArray(q.fields) && !q.fields.includes("result")));
  });

  await test("limits: every M8a operation is configured, free and cached until the input changes", async () => {
    const limits = require("../apiLimits").google;
    for (const op of ["searchConsoleDailyHistory", "searchConsoleDailyGenerativeAi", "ga4DailyLandingPage"]) {
      assert.ok(limits[op], op);
      assert.strictEqual(limits[op].cacheTtlMs, null);
      assert.ok(limits[op].maxRequestsPerBusinessPerDay >= C.MAX_DAYS_PER_RUN);
    }
  });

  await test("security rules: M8a collections are admin-read, never client-written; locks closed", async () => {
    const rules = fs.readFileSync(path.join(__dirname, "..", "..", "firestore.rules"), "utf8");
    const block = (name) => {
      const i = rules.indexOf(`match /${name}/`);
      assert.ok(i >= 0, `rules for ${name}`);
      return rules.slice(i, rules.indexOf("}", rules.indexOf("} {", i) + 3) + 1);
    };
    for (const c of ["gscDailyPages", "gscDailyQueryPage", "gscDailyGenAi", "ga4DailyLandingPages", "measurementHistoryRuns"]) {
      const b = block(c);
      assert.match(b, /allow read: if isAdmin\(\);/, c);
      assert.match(b, /allow write: if false;/, c);
    }
    assert.match(block("measurementHistoryLocks"), /allow read, write: if false;/);
  });

  await test("endpoint is exported and only the store calls Google", async () => {
    const index = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
    assert.match(index, /require\("\.\/measurementHistory"\)/);
    const endpoint = fs.readFileSync(path.join(__dirname, "..", "measurementHistory.js"), "utf8");
    assert.ok(!/\.pubsub|\.schedule\(/.test(endpoint), "no schedule (M8 design AD-7)");
    assert.match(endpoint, /requireAdmin/);
    const storeSrc = fs.readFileSync(STORE, "utf8");
    assert.ok(!/semrush|anthropic/i.test(storeSrc.replace(/\/\/.*$/gm, "")), "no paid provider in M8a");
  });

  await test("adapter: GSC request shapes, startRow paging, generativeAi scope, GA4 keyEvents + generate_lead filter", async () => {
    const fake = createFakeFirestore();
    const g = loadWithFake(fake, path.join(__dirname, "..", "googleMeasurement.js"));
    const reqs = [];
    const gscClient = {
      searchanalytics: {
        query: async ({ siteUrl, requestBody }) => {
          reqs.push({ siteUrl, ...requestBody });
          if (!requestBody.dimensions) return { data: { rows: [{ clicks: 5, impressions: 100, ctr: 0.05, position: 9 }] } };
          if (requestBody.dimensions.length === 1) return { data: { rows: [{ keys: [`${O}/`], clicks: 5, impressions: 100, ctr: 0.05, position: 9 }] } };
          const total = 2500;
          const n = Math.max(0, Math.min(requestBody.rowLimit, total - requestBody.startRow));
          return { data: { rows: Array.from({ length: n }, (_, i) => ({ keys: [`q${requestBody.startRow + i}`, `${O}/`], clicks: 1, impressions: 2, ctr: 0.5, position: 3 })) } };
        }
      }
    };
    const day = await g.fetchGscDay(SITE, { date: "2026-05-01", pageSize: 1000, rowCap: 5000 }, gscClient);
    assert.strictEqual(day.queryPageRows.length, 2500);
    assert.strictEqual(day.pagesFetched, 3);
    assert.deepStrictEqual(reqs.filter((r) => r.dimensions && r.dimensions.length === 2).map((r) => r.startRow), [0, 1000, 2000]);
    assert.ok(reqs.every((r) => r.dataState === "final" && r.type === "web" && r.startDate === "2026-05-01" && r.endDate === "2026-05-01"));
    assert.strictEqual(day.possiblyTruncated, false);
    const capped = await g.fetchGscDay(SITE, { date: "2026-05-01", pageSize: 1000, rowCap: 2000 }, gscClient);
    assert.strictEqual(capped.queryPageRows.length, 2000);
    assert.strictEqual(capped.possiblyTruncated, true);
    reqs.length = 0;
    await g.fetchGscGenerativeAiDay(SITE, { date: "2026-05-20", rowCap: 5000 }, gscClient);
    assert.strictEqual(reqs[0].scope, "generativeAi");
    assert.deepStrictEqual(reqs[0].dimensions, ["page"]);
    const gaReqs = [];
    const gaClient = {
      properties: {
        runReport: async ({ property, requestBody }) => {
          gaReqs.push({ property, ...requestBody });
          const isLead = !!requestBody.dimensionFilter;
          const row = (lp, ch, ...m) => ({ dimensionValues: [{ value: lp }, { value: ch }, { value: "www.hagarlushi.com" }], metricValues: m.map((v) => ({ value: String(v) })) });
          return { data: isLead ? { rows: [row("/", "Organic Search", 2)], rowCount: 1 } : { rows: [row("/", "Organic Search", 10, 6, 2)], rowCount: 1 } };
        }
      }
    };
    const ga = await g.fetchGa4Day(GA4, { date: "2026-05-01", pageSize: 1000, rowCap: 2000 }, gaClient);
    assert.deepStrictEqual(ga.trafficRows[0], { landingPage: "/", channel: "Organic Search", hostName: "www.hagarlushi.com", sessions: 10, engagedSessions: 6, keyEvents: 2 });
    assert.deepStrictEqual(gaReqs[0].dimensions.map((d) => d.name), ["landingPage", "sessionDefaultChannelGroup", "hostName"]);
    assert.strictEqual(ga.leadRows[0].generateLeadEvents, 2);
    assert.deepStrictEqual(gaReqs[0].metrics.map((m) => m.name), ["sessions", "engagedSessions", "keyEvents"]);
    assert.ok(!JSON.stringify(gaReqs).includes('"conversions"'), "deprecated metric not used");
    assert.strictEqual(gaReqs[1].dimensionFilter.filter.stringFilter.value, "generate_lead");
  });

  console.log(results.join("\n"));
  const failed = results.filter((r) => r.startsWith("FAIL"));
  if (failed.length) {
    console.error(`\n${failed.length} measurement-history test(s) failed.`);
    process.exit(1);
  }
  console.log(`\n${results.length}/${results.length} measurement-history tests passed.`);
})();
