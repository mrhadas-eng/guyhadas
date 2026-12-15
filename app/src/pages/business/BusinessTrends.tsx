import { useEffect, useMemo, useState } from "react";
import { useOutletContext } from "react-router-dom";
import { StatCard } from "../../components/StatCard";
import { EmptyState } from "../../components/EmptyState";
import { TrendChart } from "../../components/TrendChart";
import { listenGscDailyPages, listenGscDailyGenAi, listenGa4DailyLandingPages, listenMeasurementHistoryRuns } from "../../lib/firestore";
import { syncMeasurementHistory, governedDetails, type MeasurementHistoryResult } from "../../lib/functions";
import { DECISION_TEXT, fmt, when } from "../../lib/plainLanguage";
import { comparePeriods, series, changeText } from "../../lib/trends";
import type { Ga4DailyLandingPages, GscDailyGenAi, GscDailyPages, MeasurementHistoryRun, MeasurementSourceSummary } from "../../types";
import type { BusinessContext } from "./BusinessWorkspace";

// מגמות (M8a): daily history from Search Console (web + generative AI) and
// GA4 per landing page. Everything on screen comes from Firestore listeners;
// the only function call is the "עדכון היסטוריה" button (free Google APIs,
// through the governor; stored days are never fetched again).

const SOURCE_LABEL: Record<string, string> = {
  gsc: "Search Console",
  genAi: "Search Console: תשובות AI של גוגל",
  ga4: "Google Analytics"
};

function sourceLine(s: MeasurementSourceSummary): string {
  const name = SOURCE_LABEL[s.source] || s.label;
  if (s.status === "not_available") return `${name}: לא מחובר.`;
  const blocked = s.blockedReason ? ` ${DECISION_TEXT[s.blockedReason] || s.blockedReason}.` : "";
  const stopped = s.status === "stopped" || s.status === "failed" ? ` נעצר: ${s.reason || ""}${blocked}` : "";
  const left = s.remainingAfterRun ? ` נשארו ${fmt(s.remainingAfterRun)} ימים, לחיצה נוספת תמשיך.` : " ההיסטוריה מלאה.";
  return `${name}: נשמרו ${fmt(s.stored)} ימים חדשים.${s.status === "stopped" || s.status === "failed" ? stopped : left}`;
}

const dayLabel = (x: number) => new Date(x).toLocaleDateString("he-IL", { day: "numeric", month: "short", timeZone: "UTC" });

function delta(current: number, previous: number) {
  const t = changeText(current, previous);
  if (!t) return undefined;
  return { direction: t.startsWith("+") && t !== "+0%" ? ("up" as const) : t.startsWith("-") ? ("down" as const) : ("flat" as const), text: `${t} מול 28 הימים הקודמים` };
}

export default function BusinessTrends() {
  const { business } = useOutletContext<BusinessContext>();
  const [gsc, setGsc] = useState<GscDailyPages[] | null>(null);
  const [ai, setAi] = useState<GscDailyGenAi[] | null>(null);
  const [ga4, setGa4] = useState<Ga4DailyLandingPages[] | null>(null);
  const [runs, setRuns] = useState<MeasurementHistoryRun[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; lines: string[] } | null>(null);

  useEffect(() => {
    if (!business) return;
    const unsubs = [
      listenGscDailyPages(business.id, setGsc),
      listenGscDailyGenAi(business.id, setAi),
      listenGa4DailyLandingPages(business.id, setGa4),
      listenMeasurementHistoryRuns(business.id, setRuns)
    ];
    return () => unsubs.forEach((u) => u());
  }, [business]);

  const compare = useMemo(() => (gsc && ai && ga4 ? comparePeriods(gsc, ai, ga4, 28) : null), [gsc, ai, ga4]);
  const clicksPoints = useMemo(() => series(gsc || [], (d) => d.siteTotals.clicks), [gsc]);
  const aiPoints = useMemo(() => series(ai || [], (d) => d.totals.impressions), [ai]);
  const leadPoints = useMemo(() => series(ga4 || [], (d) => d.totals.generateLeadEvents), [ga4]);
  const truncated = (gsc || []).filter((d) => d.possiblyTruncated).length;

  if (!business) return <div className="loading-row">טוען…</div>;

  async function doSync() {
    setBusy(true);
    setNotice(null);
    try {
      const r: MeasurementHistoryResult = await syncMeasurementHistory(business!.id);
      if (r.status === "already_running") setNotice({ kind: "ok", lines: ["עדכון אחר כבר רץ. אפשר לנסות שוב בעוד כמה דקות."] });
      else setNotice({ kind: "ok", lines: [...r.sources.map(sourceLine), "עלות: 0 (ממשקי גוגל חינמיים)."] });
    } catch (err) {
      const d = governedDetails(err);
      setNotice({ kind: "error", lines: [`${d?.blockedReason ? (DECISION_TEXT[d.blockedReason] || d.blockedReason) + ". " : ""}${err instanceof Error ? err.message : "העדכון נכשל"}`] });
    } finally {
      setBusy(false);
    }
  }

  const loading = gsc === null || ai === null || ga4 === null || runs === null;
  const lastRun = runs && runs.length ? runs[runs.length - 1] : null;
  const s = compare?.site;

  return (
    <div className="section-block">
      <header className="page-head">
        <div>
          <h2 className="page-title">מגמות יומיות</h2>
          <div className="page-meta">
            {lastRun ? `עדכון אחרון: ${when(lastRun.completedAtMs)} · ימים עד ${lastRun.window.endDate}` : "עדיין לא נאספה היסטוריה"}
          </div>
        </div>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={doSync}>
          {busy ? "אוסף היסטוריה… (עד כמה דקות)" : "עדכון היסטוריה"}
        </button>
      </header>
      {notice && (
        <div className={notice.kind === "error" ? "login-error" : "notice-ok"}>
          {notice.lines.map((l) => (
            <div key={l}>{l}</div>
          ))}
        </div>
      )}

      {loading ? (
        <div className="loading-row">טוען…</div>
      ) : !compare ? (
        <EmptyState
          title="עדיין אין היסטוריה יומית"
          subtitle="״עדכון היסטוריה״ שומר יום אחר יום את הנתונים מ-Search Console (כולל תשובות AI של גוגל) ומ-Google Analytics לכל דף. חינם. כל לחיצה מוסיפה עד 30 ימים, ויום שנשמר לא נמשך שוב."
        />
      ) : (
        <>
          <div className="section-block">
            <h3 className="section-title">28 הימים האחרונים (עד {compare.endDate})</h3>
            <div className="stat-grid">
              <StatCard label="קליקים מגוגל" value={fmt(s!.current.clicks)} delta={delta(s!.current.clicks, s!.previous.clicks)} />
              <StatCard label="חשיפות בגוגל" value={fmt(s!.current.impressions)} delta={delta(s!.current.impressions, s!.previous.impressions)} />
              <StatCard label="חשיפות בתשובות AI של גוגל" value={fmt(s!.current.aiImpressions)} dim={!s!.current.daysWithData.genAi} delta={delta(s!.current.aiImpressions, s!.previous.aiImpressions)} />
              <StatCard label="ביקורים מחיפוש אורגני" value={fmt(s!.current.organicSessions)} dim={!s!.current.daysWithData.ga4} delta={delta(s!.current.organicSessions, s!.previous.organicSessions)} />
              <StatCard label="פניות מהאתר (generate_lead)" value={fmt(s!.current.leads)} dim={!s!.current.daysWithData.ga4} delta={delta(s!.current.leads, s!.previous.leads)} />
            </div>
            <p className="text-dim" style={{ fontSize: "0.8rem", marginTop: 8 }}>
              ימים עם נתונים בתקופה: Search Console {s!.current.daysWithData.gsc}, AI {s!.current.daysWithData.genAi}, Analytics {s!.current.daysWithData.ga4}. נתונים נשמרים רק לימים סופיים (לפחות 4 ימים אחורה).
            </p>
          </div>

          <div className="section-block">
            <h3 className="section-title">קליקים מגוגל ביום</h3>
            <div className="chart-card">
              <TrendChart points={clicksPoints} color="var(--color-accent)" formatValue={(y) => `${fmt(y)} קליקים`} formatDate={dayLabel} />
            </div>
          </div>

          <div className="section-block">
            <h3 className="section-title">חשיפות בתשובות AI של גוגל ביום (AI Overviews ו-AI Mode)</h3>
            <div className="chart-card">
              <TrendChart points={aiPoints} color="var(--color-accent)" formatValue={(y) => `${fmt(y)} חשיפות`} formatDate={dayLabel} emptyLabel="אין עדיין נתוני AI (הנתונים קיימים מ-18 במאי 2026)" />
            </div>
          </div>

          <div className="section-block">
            <h3 className="section-title">פניות מהאתר ביום (generate_lead)</h3>
            <div className="chart-card">
              <TrendChart points={leadPoints} color="var(--color-accent)" formatValue={(y) => `${fmt(y)} פניות`} formatDate={dayLabel} emptyLabel="אין עדיין נתוני Analytics" />
            </div>
          </div>

          <div className="section-block">
            <h3 className="section-title">לפי דף · 28 הימים האחרונים</h3>
            <div className="data-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>דף</th>
                    <th>קליקים</th>
                    <th>חשיפות</th>
                    <th>חשיפות AI</th>
                    <th>ביקורים אורגניים</th>
                    <th>פניות</th>
                  </tr>
                </thead>
                <tbody>
                  {compare.rows.length === 0 && (
                    <tr>
                      <td colSpan={6} className="text-muted">
                        אין נתונים
                      </td>
                    </tr>
                  )}
                  {compare.rows.map((r) => (
                    <tr key={r.pageKey}>
                      <td dir="auto">{r.pageKey}</td>
                      <td>
                        {fmt(r.current.clicks)} <span className="text-dim">{changeText(r.current.clicks, r.previous.clicks) || ""}</span>
                      </td>
                      <td>
                        {fmt(r.current.impressions)} <span className="text-dim">{changeText(r.current.impressions, r.previous.impressions) || ""}</span>
                      </td>
                      <td>{fmt(r.current.aiImpressions)}</td>
                      <td>{fmt(r.current.organicSessions)}</td>
                      <td>{fmt(r.current.leads)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {truncated > 0 && (
              <p className="text-dim" style={{ fontSize: "0.8rem", marginTop: 8 }}>
                ב-{truncated} ימים גוגל החזיר יותר שורות שאילתה×דף מהמכסה שנשמרת. הסיכומים לפי דף מלאים; פירוט השאילתות חלקי.
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
