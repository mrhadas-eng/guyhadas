// M8a trends helpers: period comparison over stored day documents.
import assert from "node:assert";
import { comparePeriods, series, periodDates, changeText } from "../src/lib/trends.ts";

const gsc = (date: string, clicks: number, impressions: number) =>
  ({ date, siteTotals: { clicks, impressions, ctr: 0, position: 0 }, pages: [{ page: "x", path: "/a", pageKey: "h/a", clicks, impressions, ctr: 0, position: 0 }] }) as never;
const ai = (date: string, impressions: number) => ({ date, totals: { clicks: 1, impressions }, pages: [{ page: "x", path: "/a", pageKey: "h/a", clicks: 1, impressions, ctr: 0 }] }) as never;
const ga = (date: string) =>
  ({ date, rows: [{ landingPage: "/a", hostName: "h", path: "/a", pageKey: "h/a", channel: "Organic Search", sessions: 3, engagedSessions: 2, keyEvents: 1, generateLeadEvents: 1 }, { landingPage: "/a", hostName: "h", path: "/a", pageKey: "h/a", channel: "Direct", sessions: 5, engagedSessions: 1, keyEvents: 0, generateLeadEvents: 1 }] }) as never;

assert.deepStrictEqual(periodDates("2026-03-02", 3), ["2026-03-02", "2026-03-01", "2026-02-28"]);
const days = ["2026-05-28", "2026-05-27", "2026-05-01", "2026-04-29"];
const r = comparePeriods(days.map((d) => gsc(d, 2, 10)), days.map((d) => ai(d, 4)), days.map(ga), 28)!;
assert.strictEqual(r.endDate, "2026-05-28");
assert.strictEqual(r.site.current.clicks, 6, "05-28, 05-27, 05-01 are inside the last 28 days");
assert.strictEqual(r.site.previous.clicks, 2, "04-29 is in the 28 days before");
assert.strictEqual(r.site.current.aiImpressions, 12);
assert.strictEqual(r.site.current.organicSessions, 9, "organic sessions only");
assert.strictEqual(r.site.current.leads, 6, "leads from every channel");
assert.strictEqual(r.rows[0].pageKey, "h/a");
assert.strictEqual(r.rows.length, 1, "Search Console and GA4 rows for one page join on host + path");
assert.strictEqual(r.site.current.daysWithData.gsc, 3);
assert.strictEqual(comparePeriods([], [], []), null);
assert.deepStrictEqual(series([gsc("2026-05-02", 1, 1), gsc("2026-05-01", 2, 2)], (d: { siteTotals: { clicks: number } }) => d.siteTotals.clicks).map((p) => p.y), [2, 1]);
assert.strictEqual(changeText(12, 10), "+20%");
assert.strictEqual(changeText(5, 0), null);
console.log("All M8a trends checks passed.");
