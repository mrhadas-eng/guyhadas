// GuyHadas Visibility OS - M8a measurement foundations: tunable numbers.
// No logic here. See docs/M8A_IMPLEMENTATION_NOTES.md for why each value is
// what it is; values marked ASSUMPTION are starting points to revisit.

module.exports = {
  SCHEMA_VERSION: 1,
  // Only days at least this old are stored. GSC "final" data usually lands
  // after 2-3 days and GA4 can still change for ~72 h. (ASSUMPTION)
  LAG_DAYS: 4,
  // How far back the history reaches (the stored window). (ASSUMPTION)
  WINDOW_DAYS: 120,
  // Missing days fetched per source per run, newest first. A full 120-day
  // backfill therefore takes 4 button presses. (ASSUMPTION)
  MAX_DAYS_PER_RUN: 30,
  // A day newer than this many days that comes back completely empty is not
  // stored (the data may simply not be final yet) and its cache identity
  // changes daily, so a later run asks again.
  RECENT_EMPTY_GRACE_DAYS: 7,
  // Search Console paging (query x page) and the per-day row cap. The cap
  // keeps both the ledger row and the stored day under Firestore's 1 MiB
  // document limit; a capped day is flagged possiblyTruncated.
  GSC_PAGE_SIZE: 1000,
  GSC_ROW_CAP: 5000,
  GA4_PAGE_SIZE: 1000,
  GA4_ROW_CAP: 2000,
  // Hard size guard for one stored day (JSON bytes of its rows).
  MAX_DAY_ROW_BYTES: 700 * 1024,
  // The Search Console API's generative-AI scope has data from this date.
  GENAI_START_DATE: "2026-05-18",
  LOCK_LEASE_MS: 10 * 60 * 1000
};
