import { Router } from "express";
import { Readable } from "stream";
import { spawnYtDlp } from "../lib/binaries";

const router = Router();
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const PLAYER_CLIENTS = ["ios", "android_vr", "android", "web"];
let preferredClient = "ios";

interface CachedUrl { url: string; mimeType: string; expiresAt: number }
const urlCache = new Map<string, CachedUrl>();

function isBotDetectionError(text: string): boolean {
  const lower = text.toLowerCase();
  return lower.includes("sign in") ||
    lower.includes("confirm you're not a bot") ||
    lower.includes("bot") ||
    lower.includes("cookies") ||
    lower.includes("login required") ||
    lower.includes("this content is not available");
}

function resolveWithClient(videoId: string, client: string): Promise<{ url: string; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawnYtDlp([
      "--extractor-args", `youtube:player_client=${client}`,
      "-f", "bv*[vcodec^=avc1][height<=720]+ba/bv*[vcodec^=avc1]+ba/18/b",
      "--get-url",
      "--no-playlist",
      "--no-warnings",
      "--no-check-certificates",
      "--no-cache-dir",
      "--extractor-retries", "3",
      "--socket-timeout", "30",
      `https://www.youtube.com/watch?v=${videoId}`,
    ], { stdio: ["ignore", "pipe", "pipe"] });

    let stdout = "";
    let stderr = "";
    const stdoutStream = proc.stdout;
    const stderrStream = proc.stderr;

    if (!stdoutStream || !stderrStream) {
      reject(new Error("yt-dlp did not expose stdout/stderr pipes"));
      return;
    }

    stdoutStream.on("data", (d: Buffer) => { stdout += d.toString(); });
    stderrStream.on("data", (d: Buffer) => { stderr += d.toString(); });

    proc.on("close", (code) => {
      if (code !== 0) {
        const err = new Error(
          stderr.includes("ERROR:") ? stderr.split("ERROR:").pop()?.trim() || `Exit ${code}` : `yt-dlp exit ${code}`
        );
        (err as any).stderr = stderr;
        (err as any).isBotBlock = isBotDetectionError(stderr);
        reject(err);
        return;
      }
      const urls = stdout.trim().split("\n").filter(Boolean);
      if (urls.length === 0) {
        reject(new Error("No stream URL found"));
        return;
      }
      resolve({ url: urls[0], mimeType: "video/mp4" });
    });

    proc.on("error", reject);
  });
}

async function resolveStreamUrl(videoId: string): Promise<{ url: string; mimeType: string }> {
  const hit = urlCache.get(videoId);
  if (hit && Date.now() < hit.expiresAt) return hit;

  const startIndex = PLAYER_CLIENTS.indexOf(preferredClient);
  const orderedClients = [
    ...PLAYER_CLIENTS.slice(startIndex >= 0 ? startIndex : 0),
    ...PLAYER_CLIENTS.slice(0, startIndex >= 0 ? startIndex : 0),
  ];

  let lastError: Error | null = null;

  for (const client of orderedClients) {
    try {
      const result = await resolveWithClient(videoId, client);
      preferredClient = client;
      urlCache.set(videoId, { ...result, expiresAt: Date.now() + 3_600_000 });
      return result;
    } catch (err: any) {
      lastError = err;
      if (err.isBotBlock) {
        console.log(`[stream] Client "${client}" blocked for ${videoId}, trying next...`);
        continue;
      }
      throw err;
    }
  }

  throw lastError || new Error("All player clients failed");
}

router.get("/stream/:videoId", async (req, res) => {
  const { videoId } = req.params;
  if (!videoId || !VIDEO_ID_RE.test(videoId)) {
    res.status(400).json({ error: "Invalid video ID" });
    return;
  }
  try {
    const { url, mimeType } = await resolveStreamUrl(videoId);
    res.json({ url, mimeType, proxyUrl: `/api/proxy/${videoId}` });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/proxy/:videoId", async (req, res) => {
  const { videoId } = req.params;
  if (!videoId || !VIDEO_ID_RE.test(videoId)) {
    res.status(400).end();
    return;
  }

  let cdnUrl: string;
  let mimeType: string;

  try {
    const resolved = await resolveStreamUrl(videoId);
    cdnUrl = resolved.url;
    mimeType = resolved.mimeType;
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    return;
  }

  const upstreamHeaders: Record<string, string> = {
    "User-Agent":
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    Accept: "*/*",
    "Accept-Encoding": "identity",
  };
  const rangeHeader = req.headers["range"];
  if (rangeHeader) upstreamHeaders["Range"] = rangeHeader;

  let upstream: Response;
  try {
    upstream = await fetch(cdnUrl, { headers: upstreamHeaders });
  } catch (err) {
    urlCache.delete(videoId);
    try {
      const resolved = await resolveStreamUrl(videoId);
      cdnUrl = resolved.url;
      mimeType = resolved.mimeType;
      upstream = await fetch(cdnUrl, { headers: upstreamHeaders });
    } catch (err2) {
      res.status(502).json({ error: "Upstream fetch failed" });
      return;
    }
  }

  res.status(upstream.status);
  res.setHeader("Content-Type", upstream.headers.get("Content-Type") ?? mimeType);
  res.setHeader("Access-Control-Allow-Origin", "*");
  const fwd = ["Content-Length", "Content-Range", "Accept-Ranges"];
  for (const h of fwd) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h, v);
  }

  if (!upstream.body) { res.end(); return; }

  const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
  nodeStream.pipe(res);
  req.on("close", () => nodeStream.destroy());
});

export default router;
