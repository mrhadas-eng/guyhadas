// M8a trends: pure helpers over the stored day documents (no Firestore, no
// function calls), so they can be tested with plain node.
import type { GscDailyPages, GscDailyGenAi, Ga4DailyLandingPages } from "../types";

export interface DayPoint {
  x: number; // epoch ms of the date (UTC midnight)
  y: number;
}

export const dateToMs = (date: string): number => Date.parse(`${date}T00:00:00Z`);

export function series<T extends { date: string }>(days: T[], pick: (d: T) => number): DayPoint[] {
  return [...days].sort((a, b) => (a.date < b.date ? -1 : 1)).map((d) => ({ x: dateToMs(d.date), y: pick(d) }));
}

// The last `n` dates (inclusive) ending at `end`, as ISO strings.
export function periodDates(end: string, n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(new Date(dateToMs(end) - i * 86400000).toISOString().slice(0, 10));
  return out;
}

export interface PeriodTotals {
  clicks: number;
  impressions: number;
  aiClicks: number;
  aiImpressions: number;
  organicSessions: number;
  leads: number;
  daysWithData: { gsc: number; genAi: number; ga4: number };
}

export interface PageTrendRow {
  pageKey: string; // host + path
  current: PeriodTotals;
  previous: PeriodTotals;
}

const empty = (): PeriodTotals => ({ clicks: 0, impressions: 0, aiClicks: 0, aiImpressions: 0, organicSessions: 0, leads: 0, daysWithData: { gsc: 0, genAi: 0, ga4: 0 } });

const isOrganic = (channel: string) => /organic search/i.test(channel);

// Site totals and per-page totals for the last `n` stored days and the `n`
// days before them. The end date is the newest Search Console day (or GA4
// when there is no Search Console history). Leads count every channel;
// sessions count organic search only, to match what SEO can move.
export function comparePeriods(gsc: GscDailyPages[], ai: GscDailyGenAi[], ga4: Ga4DailyLandingPages[], n = 28) {
  const newest = [...gsc.map((d) => d.date), ...ga4.map((d) => d.date)].sort().pop();
  if (!newest) return null;
  const cur = new Set(periodDates(newest, n));
  const prevEnd = new Date(dateToMs(newest) - n * 86400000).toISOString().slice(0, 10);
  const prev = new Set(periodDates(prevEnd, n));
  const site = { current: empty(), previous: empty() };
  const pages = new Map<string, PageTrendRow>();
  const row = (key: string) => {
    if (!pages.has(key)) pages.set(key, { pageKey: key, current: empty(), previous: empty() });
    return pages.get(key)!;
  };
  const bucket = (date: string): "current" | "previous" | null => (cur.has(date) ? "current" : prev.has(date) ? "previous" : null);

  for (const d of gsc) {
    const b = bucket(d.date);
    if (!b) continue;
    site[b].clicks += d.siteTotals.clicks;
    site[b].impressions += d.siteTotals.impressions;
    site[b].daysWithData.gsc++;
    for (const p of d.pages) {
      const r = row(p.pageKey)[b];
      r.clicks += p.clicks;
      r.impressions += p.impressions;
    }
  }
  for (const d of ai) {
    const b = bucket(d.date);
    if (!b) continue;
    site[b].aiClicks += d.totals.clicks;
    site[b].aiImpressions += d.totals.impressions;
    site[b].daysWithData.genAi++;
    for (const p of d.pages) {
      const r = row(p.pageKey)[b];
      r.aiClicks += p.clicks;
      r.aiImpressions += p.impressions;
    }
  }
  for (const d of ga4) {
    const b = bucket(d.date);
    if (!b) continue;
    site[b].daysWithData.ga4++;
    for (const x of d.rows) {
      const r = row(x.pageKey)[b];
      r.leads += x.generateLeadEvents;
      site[b].leads += x.generateLeadEvents;
      if (isOrganic(x.channel)) {
        r.organicSessions += x.sessions;
        site[b].organicSessions += x.sessions;
      }
    }
  }
  const rows = [...pages.values()].sort((a, b) => b.current.impressions - a.current.impressions || b.current.organicSessions - a.current.organicSessions || (a.pageKey < b.pageKey ? -1 : 1));
  return { endDate: newest, days: n, site, rows };
}

// "+12%" style change; null when there is no previous value to compare with.
export function changeText(current: number, previous: number): string | null {
  if (!previous) return null;
  const pct = Math.round(((current - previous) / previous) * 100);
  return `${pct > 0 ? "+" : ""}${pct}%`;
}
