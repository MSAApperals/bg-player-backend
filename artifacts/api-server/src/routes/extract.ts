import { Router } from "express";
import { spawnYtDlp } from "../lib/binaries";

const router = Router();
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

interface CachedExtraction {
  streams: any[];
  hlsManifestUrl?: string;
  title?: string;
  channelName?: string;
  lengthSeconds?: number;
  expiresAt: number;
}
const extractionCache = new Map<string, CachedExtraction>();

function ytDumpJson(videoId: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const args = [
      "--dump-json",
      "--no-download",
      "--no-warnings",
      "--no-playlist",
      `https://www.youtube.com/watch?v=${videoId}`,
    ];

    const proc = spawnYtDlp(args, { timeout: 60000 });
    const chunks: Buffer[] = [];
    let stderr = "";
    const stdout = proc.stdout;
    const stderrStream = proc.stderr;

    if (!stdout || !stderrStream) {
      reject(new Error("yt-dlp did not expose stdout/stderr pipes"));
      return;
    }

    stdout.on("data", (d: Buffer) => chunks.push(d));
    stderrStream.on("data", (d: Buffer) => {
      stderr += d.toString();
    });

    proc.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `yt-dlp exited with code ${code}`));
        return;
      }
      try {
        const json = JSON.parse(Buffer.concat(chunks).toString());
        resolve(json);
      } catch (e) {
        reject(new Error("Failed to parse yt-dlp JSON output"));
      }
    });

    proc.on("error", (e) => reject(e));
  });
}

router.get("/extract/:videoId", async (req, res) => {
  const { videoId } = req.params;
  if (!VIDEO_ID_RE.test(videoId)) {
    res.status(400).json({ error: "Invalid video ID" });
    return;
  }

  const cached = extractionCache.get(videoId);
  if (cached && Date.now() < cached.expiresAt) {
    res.json({
      streams: cached.streams,
      hlsManifestUrl: cached.hlsManifestUrl,
      title: cached.title,
      channelName: cached.channelName,
      lengthSeconds: cached.lengthSeconds,
    });
    return;
  }

  try {
    console.log(`[extract] Running yt-dlp --dump-json for ${videoId}`);
    const data = await ytDumpJson(videoId);

    const streams: any[] = [];
    for (const f of data.formats || []) {
      if (!f.url) continue;
      if (f.format_note === "storyboard") continue;
      if (f.vcodec === "none" && f.acodec === "none") continue;

      streams.push({
        url: f.url,
        itag: parseInt(f.format_id, 10) || 0,
        mimeType: buildMimeType(f),
        qualityLabel: f.format_note || (f.height ? `${f.height}p` : undefined),
        width: f.width,
        height: f.height,
        bitrate: f.tbr ? Math.round(f.tbr * 1000) : undefined,
        audioQuality: f.acodec !== "none" ? (f.audio_channels ? "AUDIO" : undefined) : undefined,
        contentLength: f.filesize_approx ? String(Math.round(f.filesize_approx)) : undefined,
        protocol: f.protocol,
        vcodec: f.vcodec,
        acodec: f.acodec,
      });
    }

    if (streams.length === 0) {
      res.status(502).json({ error: "No playable streams found" });
      return;
    }

    let hlsManifestUrl: string | undefined;
    for (const f of data.formats || []) {
      if (f.manifest_url) {
        hlsManifestUrl = f.manifest_url;
        break;
      }
    }

    const result = {
      streams,
      hlsManifestUrl,
      title: data.title,
      channelName: data.uploader || data.channel,
      lengthSeconds: data.duration,
    };

    extractionCache.set(videoId, {
      ...result,
      expiresAt: Date.now() + 3600000,
    });

    console.log(`[extract] Success for ${videoId}: ${streams.length} streams, HLS: ${!!hlsManifestUrl}`);
    res.json(result);
  } catch (err: any) {
    console.error("[extract] Error:", err.message);
    res.status(502).json({ error: err.message || "Extraction failed" });
  }
});

function buildMimeType(f: any): string {
  const parts: string[] = [];
  if (f.vcodec && f.vcodec !== "none") {
    if (f.ext === "webm") parts.push(`video/webm; codecs="${f.vcodec}"`);
    else parts.push(`video/mp4; codecs="${f.vcodec}"`);
  } else if (f.acodec && f.acodec !== "none") {
    if (f.ext === "webm") parts.push(`audio/webm; codecs="${f.acodec}"`);
    else parts.push(`audio/mp4; codecs="${f.acodec}"`);
  }
  return parts[0] || `${f.vcodec !== "none" ? "video" : "audio"}/${f.ext || "mp4"}`;
}

export default router;
