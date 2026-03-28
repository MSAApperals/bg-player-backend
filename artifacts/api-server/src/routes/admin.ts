import { Router } from "express";
import {
  getRequestLogs, getTelemetryStats, getServerLoad,
  blockIP, unblockIP, getBlockedIPs
} from "../lib/telemetry";
import { getYtDlpRuntimeInfo } from "../lib/binaries";
import { getYtDlpAuthInfo } from "../lib/resolver";

const router = Router();

router.get("/admin/stats", (_req, res) => res.json(getTelemetryStats()));

router.get("/admin/load", (_req, res) => res.json(getServerLoad()));

router.get("/admin/runtime", async (_req, res) => {
  const [ytDlp, auth] = await Promise.all([
    getYtDlpRuntimeInfo(),
    getYtDlpAuthInfo(),
  ]);

  res.json({
    ytDlp,
    auth,
    environment: {
      nodeEnv: process.env.NODE_ENV || "development",
      render: !!process.env.RENDER,
      vercel: !!process.env.VERCEL,
    },
  });
});

router.get("/admin/logs", (_req, res) => {
  const limit = parseInt(String(_req.query.limit ?? "100"), 10);
  res.json(getRequestLogs().slice(0, limit));
});

router.get("/admin/chart", (_req, res) => {
  const logs = getRequestLogs();
  const hours = Array.from({ length: 24 }, (_, i) => ({
    time: i.toString().padStart(2, "0") + ":00",
    requests: 0,
    errors: 0,
  }));
  logs.forEach(log => {
    const h = new Date(log.timestamp).getHours();
    hours[h].requests++;
    if (log.statusCode >= 400) hours[h].errors++;
  });
  res.json(hours);
});

router.get("/admin/timeseries", (req, res) => {
  const range = String(req.query.range ?? "1h");
  const now = Date.now();
  const logs = getRequestLogs();
  let bucketMs: number;
  let totalMs: number;
  let labelFn: (t: number) => string;

  if (range === "1m") { totalMs = 60_000; bucketMs = 5_000; labelFn = t => new Date(t).toLocaleTimeString("en", { second: "2-digit", minute: "2-digit" }); }
  else if (range === "10m") { totalMs = 600_000; bucketMs = 30_000; labelFn = t => new Date(t).toLocaleTimeString("en", { minute: "2-digit", second: "2-digit" }); }
  else if (range === "6h") { totalMs = 6 * 3600_000; bucketMs = 300_000; labelFn = t => new Date(t).toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit" }); }
  else { totalMs = 24 * 3600_000; bucketMs = 3600_000; labelFn = t => new Date(t).getHours().toString().padStart(2, "0") + ":00"; }

  const start = now - totalMs;
  const bucketCount = Math.max(1, Math.ceil(totalMs / bucketMs));
  const buckets = Array.from({ length: bucketCount }, (_, index) => ({
    time: labelFn(start + index * bucketMs),
    requests: 0,
    errors: 0,
    p50: 0,
    latencies: [] as number[],
  }));

  logs.forEach((log) => {
    const ts = new Date(log.timestamp).getTime();
    if (Number.isNaN(ts) || ts < start || ts >= now) return;

    const bucketIndex = Math.min(bucketCount - 1, Math.floor((ts - start) / bucketMs));
    const bucket = buckets[bucketIndex];
    bucket.requests += 1;
    if (log.statusCode >= 400) bucket.errors += 1;
    bucket.latencies.push(log.durationMs);
  });

  res.json(buckets.map((bucket) => {
    const latencies = bucket.latencies.sort((a, b) => a - b);
    return {
      time: bucket.time,
      requests: bucket.requests,
      errors: bucket.errors,
      p50: latencies[Math.floor(latencies.length * 0.5)] ?? 0,
    };
  }));
});

// IP Blocklist
router.get("/admin/blocked-ips", (_req, res) => res.json(getBlockedIPs()));

router.post("/admin/block-ip", (req, res) => {
  const { ip } = req.body;
  if (!ip) { res.status(400).json({ error: "ip is required" }); return; }
  blockIP(ip);
  res.json({ ok: true, blocked: ip });
});

router.delete("/admin/block-ip", (req, res) => {
  const { ip } = req.body;
  if (!ip) { res.status(400).json({ error: "ip is required" }); return; }
  unblockIP(ip);
  res.json({ ok: true, unblocked: ip });
});

export default router;
