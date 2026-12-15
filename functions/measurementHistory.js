// GuyHadas Visibility OS - M8a measurement foundations: HTTP endpoint.
// Auth + request parsing only; the logic lives in measurementHistoryStore.js
// (tested). Runs only on an explicit button press (no schedule, M8 design
// AD-7). Every Google call goes through runGoverned; no Semrush, no LLM.

const functions = require("firebase-functions");
const { setCors, requireAdmin } = require("./visibility");
const store = require("./measurementHistoryStore");
const adapter = require("./googleMeasurement");

exports.visibilitySyncMeasurementHistory = functions
  .runWith({ secrets: ["VISIBILITY_GOOGLE_SA_KEY"], timeoutSeconds: 540, memory: "1GB" })
  .https.onRequest(async (req, res) => {
    setCors(res);
    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }
    const user = await requireAdmin(req, res);
    if (!user) return;
    const { businessId } = req.body || {};
    if (!businessId || typeof businessId !== "string") {
      res.status(400).json({ success: false, error: "businessId is required" });
      return;
    }
    try {
      const run = await store.syncMeasurementHistory({ businessId, requestedBy: user.email, deps: { adapter } });
      res.status(200).json({ success: true, status: run.status, runId: run.runId || null, window: run.window || null, sources: run.sources, providerCalls: run.providerCalls || 0 });
    } catch (err) {
      console.error("visibilitySyncMeasurementHistory error:", err.message);
      res.status(500).json({ success: false, error: err.message });
    }
  });
