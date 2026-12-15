import { SubTabs, useSubTab } from "../../components/ui/SubTabs";
import BusinessSearch from "./BusinessSearch";
import BusinessTraffic from "./BusinessTraffic";
import BusinessTrends from "./BusinessTrends";

// מדידה - the existing Search Console and GA4 snapshot screens, plus the
// M8a daily history (מגמות).
const TABS = [
  { id: "search", label: "גוגל (Search Console)" },
  { id: "traffic", label: "תנועה לאתר (Analytics)" },
  { id: "trends", label: "מגמות יומיות" }
];

export default function BusinessMeasurement() {
  const [tab, setTab] = useSubTab(TABS, "search");
  return (
    <div>
      <SubTabs tabs={TABS} current={tab} onSelect={setTab} label="מדידה" />
      <div className="subtab-panel" role="tabpanel">{tab === "search" ? <BusinessSearch /> : tab === "trends" ? <BusinessTrends /> : <BusinessTraffic />}</div>
    </div>
  );
}
