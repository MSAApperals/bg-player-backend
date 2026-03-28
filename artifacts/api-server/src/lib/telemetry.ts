import type { Request, Response, NextFunction } from "express";
import os from "os";

export type ClientSurface = "Mobile App" | "Dashboard UI" | "API Client" | "Unknown";

export interface RequestLog {
  id: string;
  method: string;
  endpoint: string;
  statusCode: number;
  durationMs: number;
  platform: "iOS" | "Android" | "Web" | "Unknown";
  deviceLabel: string;
  surface: ClientSurface;
  timestamp: string;
  ip?: string;
  ua?: string;
}

const LOG_LIMIT = 2000;
let requestLogs: RequestLog[] = [];

// Blocked IPs set (in-memory)
export const blockedIPs = new Set<string>();

export const blockIP = (ip: string) => blockedIPs.add(ip);
export const unblockIP = (ip: string) => blockedIPs.delete(ip);
export const getBlockedIPs = () => [...blockedIPs];

export const getRequestLogs = () => requestLogs;

export const getServerLoad = () => {
  const mem = process.memoryUsage();
  const cpuLoad = os.loadavg(); // [1, 5, 15 min averages]
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  return {
    heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
    heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024),
    rssMB: Math.round(mem.rss / 1024 / 1024),
    totalMemMB: Math.round(totalMem / 1024 / 1024),
    freeMemMB: Math.round(freeMem / 1024 / 1024),
    usedMemMB: Math.round(usedMem / 1024 / 1024),
    memUsedPct: Math.round((usedMem / totalMem) * 100),
    cpuLoad1: Number(cpuLoad[0].toFixed(2)),
    cpuLoad5: Number(cpuLoad[1].toFixed(2)),
    cpuLoad15: Number(cpuLoad[2].toFixed(2)),
    uptime: Math.floor(process.uptime()),
    platform: os.platform(),
  };
};

export const getTelemetryStats = () => {
  const total = requestLogs.length;
  if (total === 0) {
    return {
      total: 0,
      avgLatency: 0,
      errorRate: "0.00",
      platforms: { iOS: 0, Android: 0, Web: 0, Unknown: 0 },
    };
  }
  const errors = requestLogs.filter((l) => l.statusCode >= 400).length;
  const avgLatency = requestLogs.reduce((a, l) => a + l.durationMs, 0) / total;
  const platforms = requestLogs.reduce((acc: any, l) => {
    acc[l.platform] = (acc[l.platform] || 0) + 1;
    return acc;
  }, { iOS: 0, Android: 0, Web: 0, Unknown: 0 });
  return {
    total,
    avgLatency: Math.round(avgLatency),
    errorRate: ((errors / total) * 100).toFixed(2),
    platforms,
  };
};

function normalizeHeaderValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
}

function normalizePlatform(value: string): RequestLog["platform"] | null {
  const source = value.trim().toLowerCase();
  if (!source) return null;
  if (source === "ios" || source === "iphone" || source === "ipad") return "iOS";
  if (source === "android") return "Android";
  if (source === "web" || source === "browser" || source === "desktop") return "Web";
  return null;
}

function detectPlatform(ua: string, explicitPlatform: string): RequestLog["platform"] {
  const headerPlatform = normalizePlatform(explicitPlatform);
  if (headerPlatform) return headerPlatform;

  if (!ua) return "Unknown";
  const u = ua.toLowerCase();
  if (
    u.includes("iphone") ||
    u.includes("ipad") ||
    u.includes("ipod") ||
    u.includes("cfnetwork")
  ) {
    return "iOS";
  }
  if (
    u.includes("android") ||
    u.includes("okhttp") ||
    u.includes("exoplayer") ||
    u.includes("dalvik")
  ) {
    return "Android";
  }
  if (
    u.includes("mozilla") ||
    u.includes("chrome") ||
    u.includes("safari") ||
    u.includes("firefox") ||
    u.includes("edg")
  ) {
    return "Web";
  }
  return "Unknown";
}

function detectDeviceLabel(
  ua: string,
  platform: RequestLog["platform"],
  explicitDevice: string,
): string {
  const headerDevice = explicitDevice.trim();
  if (headerDevice) return headerDevice.slice(0, 40);

  const u = ua.toLowerCase();
  if (u.includes("ipad")) return "iPad";
  if (u.includes("iphone") || u.includes("ipod")) return "iPhone";
  if (u.includes("android") && u.includes("mobile")) return "Android phone";
  if (
    u.includes("android") ||
    u.includes("okhttp") ||
    u.includes("exoplayer") ||
    u.includes("dalvik")
  ) {
    return "Android device";
  }
  if (u.includes("tablet")) return "Tablet";
  if (
    u.includes("windows") ||
    u.includes("macintosh") ||
    u.includes("x11") ||
    (u.includes("linux") && !u.includes("android"))
  ) {
    return "Desktop browser";
  }
  if (
    u.includes("mozilla") ||
    u.includes("chrome") ||
    u.includes("safari") ||
    u.includes("firefox") ||
    u.includes("edg")
  ) {
    return "Web browser";
  }
  if (platform === "iOS") return "iPhone";
  if (platform === "Android") return "Android device";
  if (platform === "Web") return "Web browser";
  return "Unknown device";
}

function detectSurface(req: Request, platform: RequestLog["platform"]): ClientSurface {
  const explicitSurface = normalizeHeaderValue(req.headers["x-client-surface"]).trim().toLowerCase();
  if (explicitSurface.includes("dashboard")) return "Dashboard UI";
  if (explicitSurface.includes("mobile") || explicitSurface.includes("app")) return "Mobile App";
  if (explicitSurface.includes("api") || explicitSurface.includes("server") || explicitSurface.includes("script")) {
    return "API Client";
  }
  if (req.url.startsWith("/api/admin")) return "Dashboard UI";
  if (platform === "Android" || platform === "iOS") return "Mobile App";
  if (platform === "Web") return "API Client";
  return "Unknown";
}

export const telemetryMiddleware = (req: Request, res: Response, next: NextFunction) => {
  const clientIP = (req.headers["x-forwarded-for"] as string)?.split(",")[0].trim()
    || req.socket.remoteAddress
    || "unknown";

  // Block listed IPs
  if (blockedIPs.has(clientIP)) {
    res.status(403).json({ error: "Your IP has been blocked by the server administrator." });
    return;
  }

  const endpoint = req.url.split("?")[0];
  if (endpoint.startsWith("/api/admin")) {
    next();
    return;
  }

  const start = Date.now();
  const id = Math.random().toString(36).substring(7);
  const ua = normalizeHeaderValue(req.headers["user-agent"]);
  const explicitPlatform = normalizeHeaderValue(req.headers["x-client-platform"]);
  const explicitDevice = normalizeHeaderValue(req.headers["x-client-device"]);
  const platform = detectPlatform(ua, explicitPlatform);
  const deviceLabel = detectDeviceLabel(ua, platform, explicitDevice);
  const surface = detectSurface(req, platform);

  const originalEnd = res.end.bind(res);
  res.end = function (chunk?: any, encoding?: any, callback?: any) {
    const durationMs = Date.now() - start;
    const log: RequestLog = {
      id,
      method: req.method,
      endpoint,
      statusCode: res.statusCode,
      durationMs,
      platform,
      deviceLabel,
      surface,
      timestamp: new Date().toISOString(),
      ip: clientIP,
      ua: ua.substring(0, 120),
    };
    requestLogs.unshift(log);
    if (requestLogs.length > LOG_LIMIT) requestLogs.pop();
    return originalEnd(chunk, encoding, callback);
  };

  next();
};
