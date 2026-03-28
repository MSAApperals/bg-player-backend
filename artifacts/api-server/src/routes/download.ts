import { Router } from "express";
import { execFileSync } from "child_process";
import { createReadStream, existsSync, statSync } from "fs";
import { mkdir, readdir, unlink } from "fs/promises";
import path from "path";
import { ffmpegBin, ffprobeBin, spawnYtDlp } from "../lib/binaries";

const router = Router();
const CACHE_DIR = "/tmp/bgplay";
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const PLAYER_CLIENTS = ["android_vr", "android", "web", "ios"];
let preferredClient = "android_vr";

function isBinaryAvailable(binary: string): boolean {
  try {
    execFileSync(binary, ["-version"], { stdio: "ignore", timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

const hasFfmpeg = isBinaryAvailable(ffmpegBin);
const hasFfprobe = isBinaryAvailable(ffprobeBin);

interface Job {
  state: "downloading" | "ready" | "error";
  progress: number;
  error?: string;
}
const jobs = new Map<string, Job>();
const activeProcs = new Map<string, ReturnType<typeof spawnYtDlp>>();

function normalizeQuality(quality?: string): string {
  if (!quality || quality === "direct" || quality === "auto" || quality === "best") {
    return "direct";
  }
  if (quality === "audio") return "audio";
  const parsed = parseInt(quality, 10);
  return Number.isFinite(parsed) && parsed > 0 ? String(parsed) : "direct";
}

function jobKey(videoId: string, quality?: string) {
  return `${videoId}:${normalizeQuality(quality)}`;
}

function filePath(videoId: string, quality?: string) {
  return path.join(CACHE_DIR, `${videoId}-${normalizeQuality(quality)}.mp4`);
}

function buildFormatString(quality?: string, canMux = true): string {
  const normalizedQuality = normalizeQuality(quality);

  if (normalizedQuality === "direct") {
    return [
      "b[ext=mp4][vcodec^=avc1][acodec^=mp4a][protocol!=m3u8]",
      "b[ext=mp4][protocol!=m3u8]",
      "best[ext=mp4][protocol!=m3u8][vcodec!=none][acodec!=none]",
      "best[ext=mp4][vcodec!=none][acodec!=none]",
    ].join("/");
  }

  if (normalizedQuality === "audio") {
    return "ba[acodec^=mp4a]/ba[ext=m4a]/ba/b";
  }

  const height = parseInt(normalizedQuality, 10);
  if (!canMux) {
    return [
      `b[ext=mp4][height=${height}][protocol!=m3u8]`,
      `best[ext=mp4][height=${height}][protocol!=m3u8]`,
      `b[ext=mp4][height<=${height}][protocol!=m3u8]`,
      `best[ext=mp4][height<=${height}][protocol!=m3u8]`,
      "b[ext=mp4][protocol!=m3u8]",
      "best[protocol!=m3u8]",
      "best",
    ].join("/");
  }
  return [
    `bv*[height=${height}]+ba`,
    `b[height=${height}]`,
    `bv*[height<=${height}]+ba`,
    `b[height<=${height}]`,
    `bv*+ba`,
    "best",
    "b",
  ].join("/");
}

function buildArgs(videoId: string, outPath: string, quality: string | undefined, client: string): string[] {
  const normalizedQuality = normalizeQuality(quality);
  const wantsMuxedVideo = normalizedQuality !== "audio" && normalizedQuality !== "direct";
  const canMux = wantsMuxedVideo && hasFfmpeg;
  const formatStr = buildFormatString(normalizedQuality, canMux);
  const args = [
    "--extractor-args", `youtube:player_client=${client}`,
    "-f", formatStr,
    "--no-playlist",
    "--no-warnings",
    "--no-check-certificates",
    "--no-cache-dir",
    "--extractor-retries", "3",
    "--socket-timeout", "30",
  ];

  if (canMux) {
    args.push("--merge-output-format", "mp4/mkv");
    args.push("--recode-video", "mp4");
  }

  if (canMux && ffmpegBin !== "ffmpeg") {
    args.push("--ffmpeg-location", path.dirname(ffmpegBin));
  }

  args.push("-o", outPath, `https://www.youtube.com/watch?v=${videoId}`);

  return args;
}

function isRetryableClientError(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return lower.includes("sign in") ||
    lower.includes("confirm you're not a bot") ||
    lower.includes("bot") ||
    lower.includes("cookies") ||
    lower.includes("login required") ||
    lower.includes("this content is not available") ||
    lower.includes("requested format is not available") ||
    lower.includes("only images are available for download") ||
    lower.includes("po token");
}

function tryDownloadWithClient(
  videoId: string,
  outPath: string,
  quality: string | undefined,
  client: string,
  clientIndex: number,
  key: string
): void {
  const args = buildArgs(videoId, outPath, quality, client);
  const proc = spawnYtDlp(args, { stdio: ["ignore", "pipe", "pipe"] });
  activeProcs.set(key, proc);

  let stderrOutput = "";
  const stdoutStream = proc.stdout;
  const stderrStream = proc.stderr;

  if (!stdoutStream || !stderrStream) {
    activeProcs.delete(key);
    jobs.set(key, { state: "error", progress: 0, error: "yt-dlp did not expose stdout/stderr pipes" });
    return;
  }

  const onData = (data: Buffer) => {
    const text = data.toString();
    const match = text.match(/(\d+\.?\d*)%/);
    if (match) {
      const pct = Math.min(99, Math.round(parseFloat(match[1])));
      const job = jobs.get(key);
      if (job && job.state === "downloading") job.progress = pct;
    }
  };

  stdoutStream.on("data", onData);
  stderrStream.on("data", (data: Buffer) => {
    stderrOutput += data.toString();
    onData(data);
  });

  proc.on("close", async (code) => {
    activeProcs.delete(key);

    if (code === 0 && existsSync(outPath) && statSync(outPath).size > 0) {
      preferredClient = client;
      jobs.set(key, { state: "ready", progress: 100 });
      return;
    }

    if (existsSync(outPath)) {
      await unlink(outPath).catch(() => {});
    }

    if (isRetryableClientError(stderrOutput) && clientIndex + 1 < PLAYER_CLIENTS.length) {
      const nextClient = PLAYER_CLIENTS[clientIndex + 1];
      console.log(`[download] Client "${client}" failed for ${videoId} (${normalizeQuality(quality)}), retrying with "${nextClient}"`);
      jobs.set(key, { state: "downloading", progress: 0 });
      tryDownloadWithClient(videoId, outPath, quality, nextClient, clientIndex + 1, key);
      return;
    }

    const errMsg = stderrOutput.includes("ERROR:")
      ? stderrOutput.split("ERROR:").pop()?.trim().substring(0, 200) || `Exit code ${code}`
      : `yt-dlp exited with code ${code}`;
    jobs.set(key, { state: "error", progress: 0, error: errMsg });
  });

  proc.on("error", (err) => {
    activeProcs.delete(key);
    jobs.set(key, { state: "error", progress: 0, error: err.message });
  });
}

async function startDownload(videoId: string, quality?: string): Promise<void> {
  await mkdir(CACHE_DIR, { recursive: true });
  const normalizedQuality = normalizeQuality(quality);
  const key = jobKey(videoId, normalizedQuality);
  const outPath = filePath(videoId, normalizedQuality);

  if (existsSync(outPath)) {
    await unlink(outPath).catch(() => {});
  }

  jobs.set(key, { state: "downloading", progress: 0 });

  const startIndex = PLAYER_CLIENTS.indexOf(preferredClient);
  const orderedClients = [
    ...PLAYER_CLIENTS.slice(startIndex >= 0 ? startIndex : 0),
    ...PLAYER_CLIENTS.slice(0, startIndex >= 0 ? startIndex : 0),
  ];

  const firstClient = orderedClients[0];
  const firstIndex = PLAYER_CLIENTS.indexOf(firstClient);

  tryDownloadWithClient(videoId, outPath, normalizedQuality, firstClient, firstIndex, key);
}

function isValidCachedFile(fp: string): boolean {
  if (!hasFfprobe) {
    try {
      return statSync(fp).size > 128 * 1024;
    } catch {
      return false;
    }
  }

  try {
    const out = execFileSync(
      ffprobeBin,
      [
        "-v",
        "quiet",
        "-show_entries",
        "stream=codec_name,codec_type",
        "-print_format",
        "csv=p=0",
        fp,
      ],
      { timeout: 5000 },
    ).toString();
    const lines = out.trim().split("\n").map((s: string) => s.trim());
    const hasVideo = lines.some((l: string) => l.includes("video"));
    const hasH264 = lines.some((l: string) => l.includes("h264"));
    const hasAudio = lines.some((l: string) => l.includes("audio"));
    if (hasVideo) return hasH264;
    return hasAudio;
  } catch {
    return false;
  }
}

function getCachedState(key: string, fp: string): Job | null {
  if (!existsSync(fp)) return null;

  if (isValidCachedFile(fp)) {
    const readyState: Job = { state: "ready", progress: 100 };
    jobs.set(key, readyState);
    return readyState;
  }

  if (activeProcs.has(key)) {
    return jobs.get(key) ?? { state: "downloading", progress: 99 };
  }

  unlink(fp).catch(() => {});
  jobs.delete(key);
  return null;
}

router.post("/download/cancel/:videoId", async (req, res) => {
  const { videoId } = req.params;
  if (!VIDEO_ID_RE.test(videoId)) {
    res.status(400).json({ error: "Invalid video ID" });
    return;
  }

  const rawQuality = typeof req.query.quality === "string" ? req.query.quality : undefined;
  const quality = rawQuality ? normalizeQuality(rawQuality) : undefined;
  const keys = quality
    ? [jobKey(videoId, quality)]
    : Array.from(new Set([
        ...Array.from(activeProcs.keys()),
        ...Array.from(jobs.keys()),
      ].filter((key) => key.startsWith(`${videoId}:`))));

  for (const key of keys) {
    const proc = activeProcs.get(key);
    if (proc) {
      proc.kill("SIGTERM");
      activeProcs.delete(key);
    }
    jobs.delete(key);
  }

  if (quality) {
    const fp = filePath(videoId, quality);
    if (existsSync(fp)) {
      await unlink(fp).catch(() => {});
    }
  } else {
    const entries = await readdir(CACHE_DIR).catch(() => [] as string[]);
    await Promise.all(
      entries
        .filter((name) => name === `${videoId}.mp4` || name.startsWith(`${videoId}-`))
        .map((name) => unlink(path.join(CACHE_DIR, name)).catch(() => {}))
    );
  }

  res.json({ state: "cancelled" });
});

router.post("/download/:videoId", async (req, res) => {
  const { videoId } = req.params;
  const quality = normalizeQuality(typeof req.query.quality === "string" ? req.query.quality : undefined);
  if (!VIDEO_ID_RE.test(videoId)) {
    res.status(400).json({ error: "Invalid video ID" });
    return;
  }

  const key = jobKey(videoId, quality);
  const fp = filePath(videoId, quality);
  const cachedState = getCachedState(key, fp);
  if (cachedState) {
    res.json(cachedState);
    return;
  }

  const existing = jobs.get(key);
  if (existing && existing.state !== "error") {
    res.json(existing);
    return;
  }

  startDownload(videoId, quality).catch((error) => {
    jobs.set(key, {
      state: "error",
      progress: 0,
      error: error instanceof Error ? error.message : "Failed to start download",
    });
  });
  res.json({ state: "downloading", progress: 0 });
});

router.get("/download/status/:videoId", async (req, res) => {
  const { videoId } = req.params;
  if (!VIDEO_ID_RE.test(videoId)) {
    res.status(400).json({ error: "Invalid video ID" });
    return;
  }

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");

  const quality = normalizeQuality(typeof req.query.quality === "string" ? req.query.quality : undefined);
  const key = jobKey(videoId, quality);
  const fp = filePath(videoId, quality);
  const cachedState = getCachedState(key, fp);
  if (cachedState) {
    res.json(cachedState);
    return;
  }

  const job = jobs.get(key);
  if (!job) {
    res.json({ state: "idle", progress: 0 });
    return;
  }
  res.json(job);
});

router.get("/video/:videoId", (req, res) => {
  const { videoId } = req.params;
  if (!VIDEO_ID_RE.test(videoId)) {
    res.status(400).end();
    return;
  }

  const quality = normalizeQuality(typeof req.query.quality === "string" ? req.query.quality : undefined);
  const key = jobKey(videoId, quality);
  const fp = filePath(videoId, quality);
  if (!existsSync(fp)) {
    res.status(404).json({ error: "Not downloaded yet. Call POST /api/download/:videoId first." });
    return;
  }

  if (!isValidCachedFile(fp)) {
    if (activeProcs.has(key)) {
      res.status(409).json({ error: "Video is still being finalized." });
      return;
    }
    unlink(fp).catch(() => {});
    jobs.delete(key);
    res.status(404).json({ error: "Not downloaded yet. Call POST /api/download/:videoId first." });
    return;
  }

  const { size } = statSync(fp);
  const rangeHeader = req.headers["range"];

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Content-Type", "video/mp4");
  res.setHeader("Accept-Ranges", "bytes");

  if (rangeHeader) {
    const [, s, e] = rangeHeader.replace(/bytes=/, "").match(/(\d*)-(\d*)/) ?? [];
    const start = s ? parseInt(s, 10) : 0;
    const end = e ? parseInt(e, 10) : size - 1;
    const chunkLen = end - start + 1;

    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Content-Length": chunkLen,
    });
    createReadStream(fp, { start, end }).pipe(res);
  } else {
    res.setHeader("Content-Length", size);
    res.status(200);
    createReadStream(fp).pipe(res);
  }
});

export default router;
