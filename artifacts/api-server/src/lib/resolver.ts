import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import ytdl from "@distube/ytdl-core";
import Innertube from "youtubei.js";
import { spawnYtDlp } from "./binaries";
import { Platform } from "../../node_modules/youtubei.js/dist/src/utils/Utils.js";

export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const PLAYER_CLIENTS = ["tv", "web_safari", "ios", "android", "mweb", "web"] as const;
const INNERTUBE_CLIENT_TYPES = ["ANDROID", "WEB", "MWEB", "iOS"] as const;

const innertubeClients = new Map<string, Promise<Innertube>>();
let innertubeEvaluatorInstalled = false;
let cachedYtDlpCookiesPath: string | null | undefined;

type NormalizedQuality = "direct" | "audio" | number;
type YtDlpCookieSource = "env:file" | "env:inline" | "bundled" | "none";

type YtDlpFormat = {
  url?: string;
  format_id?: string;
  format_note?: string;
  width?: number;
  height?: number;
  tbr?: number;
  audio_channels?: number;
  filesize_approx?: number;
  protocol?: string;
  vcodec?: string;
  acodec?: string;
  ext?: string;
  manifest_url?: string;
};

type YtDlpDump = {
  formats?: YtDlpFormat[];
  title?: string;
  uploader?: string;
  channel?: string;
  duration?: number;
  thumbnail?: string;
  thumbnails?: Array<{ url?: string }>;
  manifest_url?: string;
};

type YtdlVideoInfo = {
  formats?: Array<{
    url?: string;
    itag?: number;
    mimeType?: string;
    bitrate?: number;
    audioBitrate?: number;
    width?: number;
    height?: number;
    contentLength?: string;
    qualityLabel?: string;
    audioQuality?: string;
    audioChannels?: number;
    isLive?: boolean;
    isHLS?: boolean;
    isDashMPD?: boolean;
    hasVideo?: boolean;
    hasAudio?: boolean;
    videoCodec?: string;
    audioCodec?: string;
    container?: string;
  }>;
  videoDetails?: {
    title?: string;
    author?: { name?: string };
    lengthSeconds?: string;
    thumbnails?: Array<{ url?: string }>;
  };
  player_response?: {
    streamingData?: {
      hlsManifestUrl?: string;
    };
  };
};

export type ResolvedContentType = "progressive" | "hls" | "audio";

export interface ResolvedVariant {
  url: string;
  mimeType: string;
  contentType: ResolvedContentType;
  qualityLabel?: string;
  expiresAt?: string;
}

export interface ResolvedMedia {
  videoId: string;
  title?: string;
  channelName?: string;
  lengthSeconds?: number;
  thumbnail?: string;
  playback: ResolvedVariant;
  download?: ResolvedVariant;
}

export interface ResolverDebugAttempt {
  resolver: string;
  ok: boolean;
  error?: string;
}

export class ResolveMediaError extends Error {
  attempts: ResolverDebugAttempt[];

  constructor(message: string, attempts: ResolverDebugAttempt[]) {
    super(message);
    this.name = "ResolveMediaError";
    this.attempts = attempts;
  }
}

interface ParsedStream {
  url: string;
  itag: number;
  mimeType: string;
  qualityLabel?: string;
  width?: number;
  height?: number;
  bitrate?: number;
  audioQuality?: string;
  contentLength?: string;
  protocol?: string;
  vcodec?: string;
  acodec?: string;
}

type InnertubeInfo = Awaited<ReturnType<Innertube["getBasicInfo"]>>;
type InnertubeFormat = NonNullable<NonNullable<InnertubeInfo["streaming_data"]>["formats"]>[number]
  | NonNullable<NonNullable<InnertubeInfo["streaming_data"]>["adaptive_formats"]>[number];

function normalizeQuality(quality?: string): NormalizedQuality {
  if (!quality || quality === "auto" || quality === "best" || quality === "direct") {
    return "direct";
  }

  if (quality === "audio") {
    return "audio";
  }

  const parsed = Number.parseInt(quality, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : "direct";
}

function installInnertubeEvaluator(): void {
  if (innertubeEvaluatorInstalled) return;

  // youtubei.js extracts the player transform correctly, but on Node/Vercel it
  // needs an evaluator to run that reduced script and return deciphered URLs.
  Platform.load({
    ...Platform.shim,
    eval(data, env) {
      const sandbox: Record<string, unknown> = {
        ...env,
        URL,
        URLSearchParams,
        encodeURIComponent,
        decodeURIComponent,
      };
      sandbox.globalThis = sandbox;
      sandbox.window = sandbox;
      sandbox.self = sandbox;
      sandbox.global = sandbox;

      return new vm.Script(`(function(){\n${data.output}\n})()`, {
        filename: "youtube-player-eval.js",
      }).runInContext(vm.createContext(sandbox), { timeout: 2000 });
    },
  });

  innertubeEvaluatorInstalled = true;
}

function getInnertubeClient(clientType: string): Promise<Innertube> {
  installInnertubeEvaluator();

  const existing = innertubeClients.get(clientType);
  if (existing) {
    return existing;
  }

  const created = Innertube.create({
      retrieve_player: true,
      generate_session_locally: true,
      client_type: clientType as never,
    }).catch((error) => {
      innertubeClients.delete(clientType);
      throw error;
    });
  innertubeClients.set(clientType, created);

  return created;
}

function isBotDetectionError(text: string): boolean {
  const lower = text.toLowerCase();
  return lower.includes("sign in")
    || lower.includes("confirm you're not a bot")
    || lower.includes("bot")
    || lower.includes("cookies")
    || lower.includes("login required")
    || lower.includes("this content is not available")
    || lower.includes("po token");
}

function buildMimeType(format: YtDlpFormat): string {
  if (format.vcodec && format.vcodec !== "none") {
    if (format.ext === "webm") {
      return `video/webm; codecs="${format.vcodec}"`;
    }
    return `video/mp4; codecs="${format.vcodec}"`;
  }

  if (format.acodec && format.acodec !== "none") {
    if (format.ext === "webm") {
      return `audio/webm; codecs="${format.acodec}"`;
    }
    return `audio/mp4; codecs="${format.acodec}"`;
  }

  return `${format.vcodec && format.vcodec !== "none" ? "video" : "audio"}/${format.ext || "mp4"}`;
}

function parseStreams(formats: YtDlpFormat[]): ParsedStream[] {
  const streams: ParsedStream[] = [];

  for (const format of formats) {
    if (!format.url) continue;
    if (format.format_note === "storyboard") continue;
    if (format.vcodec === "none" && format.acodec === "none") continue;

    const parsedItag = Number.parseInt(format.format_id || "", 10);

    streams.push({
      url: format.url,
      itag: Number.isFinite(parsedItag) ? parsedItag : 0,
      mimeType: buildMimeType(format),
      qualityLabel: format.format_note || (format.height ? `${format.height}p` : undefined),
      width: format.width,
      height: format.height,
      bitrate: format.tbr ? Math.round(format.tbr * 1000) : undefined,
      audioQuality: format.acodec && format.acodec !== "none"
        ? (format.audio_channels ? "AUDIO" : undefined)
        : undefined,
      contentLength: format.filesize_approx ? String(Math.round(format.filesize_approx)) : undefined,
      protocol: format.protocol,
      vcodec: format.vcodec,
      acodec: format.acodec,
    });
  }

  return streams;
}

function parseYtdlStreams(formats: NonNullable<YtdlVideoInfo["formats"]>): ParsedStream[] {
  const streams: ParsedStream[] = [];

  for (const format of formats) {
    if (!format.url) continue;

    streams.push({
      url: format.url,
      itag: format.itag ?? 0,
      mimeType: format.mimeType || `${format.hasVideo ? "video" : "audio"}/${format.container || "mp4"}`,
      qualityLabel: format.qualityLabel,
      width: format.width,
      height: format.height,
      bitrate: format.bitrate ?? (format.audioBitrate ? format.audioBitrate * 1000 : undefined),
      audioQuality: format.hasAudio ? (format.audioQuality || (format.audioChannels ? "AUDIO" : undefined)) : undefined,
      contentLength: format.contentLength,
      protocol: format.isHLS ? "m3u8" : (format.isDashMPD ? "dash" : undefined),
      vcodec: format.videoCodec,
      acodec: format.audioCodec,
    });
  }

  return streams;
}

function hasVideo(stream: ParsedStream): boolean {
  const mimeType = stream.mimeType || "";
  const vcodec = stream.vcodec || "";
  return mimeType.includes("video/") || (vcodec !== "" && vcodec !== "none") || (!!stream.width && !!stream.height);
}

function hasAudio(stream: ParsedStream): boolean {
  const acodec = stream.acodec || "";
  return !!stream.audioQuality || (acodec !== "" && acodec !== "none");
}

function isAudioOnly(stream: ParsedStream): boolean {
  return !hasVideo(stream) && hasAudio(stream);
}

function isHlsStream(stream: ParsedStream): boolean {
  const protocol = stream.protocol || "";
  const mimeType = stream.mimeType || "";
  return protocol === "m3u8_native"
    || protocol === "m3u8"
    || mimeType.includes("application/x-mpegURL")
    || mimeType.includes("m3u8");
}

function isH264Video(stream: ParsedStream): boolean {
  const mimeType = stream.mimeType || "";
  const vcodec = stream.vcodec || "";
  return (mimeType.includes("avc1") || vcodec.startsWith("avc1")) && hasVideo(stream);
}

function isAacAudio(stream: ParsedStream): boolean {
  const mimeType = stream.mimeType || "";
  const acodec = stream.acodec || "";
  return (mimeType.includes("audio/mp4") || acodec.startsWith("mp4a")) && hasAudio(stream);
}

function sortByHeightThenBitrateDesc(a: ParsedStream, b: ParsedStream): number {
  return (b.height ?? 0) - (a.height ?? 0) || (b.bitrate ?? 0) - (a.bitrate ?? 0);
}

function sortByBitrateDesc(a: ParsedStream, b: ParsedStream): number {
  return (b.bitrate ?? 0) - (a.bitrate ?? 0);
}

function pickForHeight(streams: ParsedStream[], quality: NormalizedQuality): ParsedStream | undefined {
  if (streams.length === 0) return undefined;
  if (quality === "direct") return streams[0];
  if (quality === "audio") return streams[0];
  return streams.find((stream) => (stream.height ?? Number.MAX_SAFE_INTEGER) <= quality) ?? streams[0];
}

function extractExpiresAt(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const rawExpire = parsed.searchParams.get("expire") || parsed.searchParams.get("expires");
    if (!rawExpire) return undefined;

    const numeric = Number(rawExpire);
    if (!Number.isFinite(numeric)) return undefined;

    const timestamp = numeric > 1_000_000_000_000 ? numeric : numeric * 1000;
    return new Date(timestamp).toISOString();
  } catch {
    return undefined;
  }
}

function toVariant(stream: ParsedStream, contentType: ResolvedContentType): ResolvedVariant {
  return {
    url: stream.url,
    mimeType: stream.mimeType,
    contentType,
    qualityLabel: stream.qualityLabel,
    expiresAt: extractExpiresAt(stream.url),
  };
}

function toQualityCandidates(quality: NormalizedQuality): string[] {
  if (quality === "audio") return ["best"];
  if (quality === "direct") return ["best", "bestefficiency"];

  const ladder = [2160, 1440, 1080, 720, 480, 360, 240, 144];
  const descending = ladder
    .filter((height) => height <= quality)
    .map((height) => `${height}p`);

  return [...new Set([...descending, "best", "bestefficiency"])];
}

async function decipherInnertubeFormatUrl(
  format: InnertubeFormat,
  player: Innertube["session"]["player"],
): Promise<string | undefined> {
  const directUrl = typeof format?.url === "string" && format.url.length > 0
    ? format.url
    : undefined;
  if (directUrl) return directUrl;

  if (player && typeof format?.decipher === "function") {
    try {
      const deciphered = await format.decipher(player);
      if (typeof deciphered === "string" && deciphered.length > 0) {
        return deciphered;
      }
    } catch {}
  }

  return undefined;
}

function toVariantFromInnertube(
  format: InnertubeFormat,
  url: string,
  contentType: ResolvedContentType,
): ResolvedVariant {
  return {
    url,
    mimeType: format.mime_type || "video/mp4",
    contentType,
    qualityLabel: format.quality_label || undefined,
    expiresAt: extractExpiresAt(url),
  };
}

async function chooseInnertubeVariant(
  info: InnertubeInfo,
  optionsList: Array<{
    type: "audio" | "video" | "video+audio";
    format: string;
    quality: string;
    contentType: ResolvedContentType;
  }>,
): Promise<ResolvedVariant | undefined> {
  for (const options of optionsList) {
    try {
      const format = info.chooseFormat({
        type: options.type,
        format: options.format,
        quality: options.quality,
      }) as InnertubeFormat;
      const url = await decipherInnertubeFormatUrl(format, info.actions.session.player);
      if (!url) continue;
      return toVariantFromInnertube(format, url, options.contentType);
    } catch {}
  }

  return undefined;
}

function selectInnertubeThumbnail(info: InnertubeInfo): string | undefined {
  const thumbnails = info.basic_info?.thumbnail || [];
  return thumbnails[thumbnails.length - 1]?.url;
}

async function resolveMediaWithInnertube(videoId: string, quality: NormalizedQuality): Promise<ResolvedMedia> {
  let lastError: Error | null = null;
  const clientErrors: string[] = [];

  for (const clientType of INNERTUBE_CLIENT_TYPES) {
    try {
      const yt = await getInnertubeClient(clientType);
      const info = await yt.getBasicInfo(videoId);
      const qualityCandidates = toQualityCandidates(quality);
      const progressiveQualityAttempts = qualityCandidates.flatMap((candidate) => ([
        { type: "video+audio" as const, format: "mp4", quality: candidate, contentType: "progressive" as const },
        { type: "video+audio" as const, format: "any" as const, quality: candidate, contentType: "progressive" as const },
      ]));
      const audioAttempts = [
        { type: "audio" as const, format: "mp4", quality: "best", contentType: "audio" as const },
        { type: "audio" as const, format: "any" as const, quality: "best", contentType: "audio" as const },
        { type: "video+audio" as const, format: "mp4", quality: "bestefficiency", contentType: "progressive" as const },
        { type: "video+audio" as const, format: "any" as const, quality: "bestefficiency", contentType: "progressive" as const },
      ];

      const playback = quality === "audio"
        ? await chooseInnertubeVariant(info, audioAttempts)
        : await chooseInnertubeVariant(info, progressiveQualityAttempts);

      const hlsManifestUrl = info.streaming_data?.hls_manifest_url;
      const playbackWithHlsFallback = playback || (quality !== "audio" && hlsManifestUrl
        ? {
            url: hlsManifestUrl,
            mimeType: "application/x-mpegURL",
            contentType: "hls" as const,
            expiresAt: extractExpiresAt(hlsManifestUrl),
          }
        : undefined);

      if (!playbackWithHlsFallback) {
        throw new Error(`No playable media found for client ${clientType}`);
      }

      const download = quality === "audio"
        ? await chooseInnertubeVariant(info, audioAttempts)
        : await chooseInnertubeVariant(info, progressiveQualityAttempts);

      return {
        videoId,
        title: info.basic_info?.title,
        channelName: info.basic_info?.author,
        lengthSeconds: typeof info.basic_info?.duration === "number" ? info.basic_info.duration : undefined,
        thumbnail: selectInnertubeThumbnail(info),
        playback: playbackWithHlsFallback,
        download,
      };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      clientErrors.push(`${clientType}: ${lastError.message}`);
    }
  }

  if (clientErrors.length > 0) {
    throw new Error(clientErrors.join(" | "));
  }

  throw lastError || new Error("No playable media found");
}

function pickAudioStream(streams: ParsedStream[]): ParsedStream | undefined {
  const aacAudio = streams
    .filter((stream) => !isHlsStream(stream) && isAudioOnly(stream) && isAacAudio(stream))
    .sort(sortByBitrateDesc);
  if (aacAudio[0]) return aacAudio[0];

  const anyDirectAudio = streams
    .filter((stream) => !isHlsStream(stream) && isAudioOnly(stream))
    .sort(sortByBitrateDesc);
  if (anyDirectAudio[0]) return anyDirectAudio[0];

  return streams
    .filter((stream) => isAudioOnly(stream))
    .sort(sortByBitrateDesc)[0];
}

function pickPlaybackVariant(
  streams: ParsedStream[],
  quality: NormalizedQuality,
  hlsManifestUrl?: string,
): ResolvedVariant | undefined {
  if (quality === "audio") {
    const bestAudio = pickAudioStream(streams);
    return bestAudio ? toVariant(bestAudio, "audio") : undefined;
  }

  const hlsH264 = streams
    .filter((stream) => isHlsStream(stream) && hasVideo(stream) && hasAudio(stream) && isH264Video(stream) && stream.height)
    .sort(sortByHeightThenBitrateDesc);
  const bestHlsH264 = pickForHeight(hlsH264, quality);
  if (bestHlsH264) {
    return toVariant(bestHlsH264, "hls");
  }

  const combinedH264 = streams
    .filter((stream) => !isHlsStream(stream) && hasVideo(stream) && hasAudio(stream) && isH264Video(stream))
    .sort(sortByHeightThenBitrateDesc);
  const bestCombinedH264 = pickForHeight(combinedH264, quality);
  if (bestCombinedH264) {
    return toVariant(bestCombinedH264, "progressive");
  }

  const combinedAny = streams
    .filter((stream) => !isHlsStream(stream) && hasVideo(stream) && hasAudio(stream))
    .sort(sortByHeightThenBitrateDesc);
  const bestCombinedAny = pickForHeight(combinedAny, quality);
  if (bestCombinedAny) {
    return toVariant(bestCombinedAny, "progressive");
  }

  const anyHls = streams
    .filter((stream) => isHlsStream(stream) && hasVideo(stream) && hasAudio(stream))
    .sort(sortByHeightThenBitrateDesc);
  const bestAnyHls = pickForHeight(anyHls, quality);
  if (bestAnyHls) {
    return toVariant(bestAnyHls, "hls");
  }

  if (hlsManifestUrl) {
    return {
      url: hlsManifestUrl,
      mimeType: "application/x-mpegURL",
      contentType: "hls",
      expiresAt: extractExpiresAt(hlsManifestUrl),
    };
  }

  const fallbackDirect = streams
    .filter((stream) => !isHlsStream(stream) && hasVideo(stream) && hasAudio(stream))
    .sort(sortByHeightThenBitrateDesc)[0];
  if (fallbackDirect) {
    return toVariant(fallbackDirect, "progressive");
  }

  const fallbackHls = streams
    .filter((stream) => isHlsStream(stream) && hasVideo(stream) && hasAudio(stream))
    .sort(sortByHeightThenBitrateDesc)[0];
  if (fallbackHls) {
    return toVariant(fallbackHls, "hls");
  }

  const fallbackAudio = pickAudioStream(streams);
  if (fallbackAudio) {
    return toVariant(fallbackAudio, "audio");
  }

  return undefined;
}

function pickDownloadVariant(
  streams: ParsedStream[],
  quality: NormalizedQuality,
): ResolvedVariant | undefined {
  if (quality === "audio") {
    const audio = pickAudioStream(streams);
    return audio ? toVariant(audio, "audio") : undefined;
  }

  const combinedH264 = streams
    .filter((stream) => !isHlsStream(stream) && hasVideo(stream) && hasAudio(stream) && isH264Video(stream))
    .sort(sortByHeightThenBitrateDesc);
  const bestCombinedH264 = pickForHeight(combinedH264, quality);
  if (bestCombinedH264) {
    return toVariant(bestCombinedH264, "progressive");
  }

  const combinedAny = streams
    .filter((stream) => !isHlsStream(stream) && hasVideo(stream) && hasAudio(stream))
    .sort(sortByHeightThenBitrateDesc);
  const bestCombinedAny = pickForHeight(combinedAny, quality);
  if (bestCombinedAny) {
    return toVariant(bestCombinedAny, "progressive");
  }

  return undefined;
}

function selectThumbnail(data: YtDlpDump): string | undefined {
  const thumbnails = data.thumbnails || [];
  for (let index = thumbnails.length - 1; index >= 0; index -= 1) {
    const candidate = thumbnails[index]?.url;
    if (candidate) return candidate;
  }
  return data.thumbnail;
}

async function getYtDlpCookiesPath(): Promise<string | undefined> {
  if (cachedYtDlpCookiesPath !== undefined) {
    return cachedYtDlpCookiesPath ?? undefined;
  }

  const explicitFile = process.env.YT_DLP_COOKIES_FILE;
  if (explicitFile) {
    cachedYtDlpCookiesPath = explicitFile;
    return explicitFile;
  }

  const inlineCookies = process.env.YT_DLP_COOKIES_TXT;
  const encodedCookies = process.env.YT_DLP_COOKIES_B64;
  const cookieContents = inlineCookies
    || (encodedCookies ? Buffer.from(encodedCookies, "base64").toString("utf8") : "");

  const writeCookiesToTmp = async (contents: string): Promise<string> => {
    const cookiesDir = path.join(os.tmpdir(), "bgplay-auth");
    const cookiesPath = path.join(cookiesDir, "youtube-cookies.txt");
    await mkdir(cookiesDir, { recursive: true });
    await writeFile(cookiesPath, contents, "utf8");
    return cookiesPath;
  };

  if (!cookieContents.trim()) {
    const bundledCandidates = [
      path.resolve(__dirname, "auth/youtube-cookies.txt"),
      path.resolve(process.cwd(), "dist/auth/youtube-cookies.txt"),
      path.resolve(process.cwd(), "auth/youtube-cookies.txt"),
    ];

    for (const candidate of bundledCandidates) {
      try {
        const candidateContents = await readFile(candidate, "utf8");
        if (candidateContents.trim()) {
          const tmpCookiesPath = await writeCookiesToTmp(candidateContents);
          cachedYtDlpCookiesPath = tmpCookiesPath;
          return tmpCookiesPath;
        }
      } catch {}
    }

    cachedYtDlpCookiesPath = null;
    return undefined;
  }

  const cookiesPath = await writeCookiesToTmp(cookieContents);
  cachedYtDlpCookiesPath = cookiesPath;
  return cookiesPath;
}

export async function getYtDlpAuthInfo(): Promise<{
  configured: boolean;
  source: YtDlpCookieSource;
  path?: string;
}> {
  const explicitFile = process.env.YT_DLP_COOKIES_FILE;
  if (explicitFile) {
    return {
      configured: true,
      source: "env:file",
      path: explicitFile,
    };
  }

  const inlineCookies = process.env.YT_DLP_COOKIES_TXT;
  const encodedCookies = process.env.YT_DLP_COOKIES_B64;
  if (inlineCookies?.trim() || encodedCookies?.trim()) {
    return {
      configured: true,
      source: "env:inline",
      path: await getYtDlpCookiesPath(),
    };
  }

  const bundledCandidates = [
    path.resolve(__dirname, "auth/youtube-cookies.txt"),
    path.resolve(process.cwd(), "dist/auth/youtube-cookies.txt"),
    path.resolve(process.cwd(), "auth/youtube-cookies.txt"),
  ];

  for (const candidate of bundledCandidates) {
    try {
      const candidateContents = await readFile(candidate, "utf8");
      if (candidateContents.trim()) {
        return {
          configured: true,
          source: "bundled",
          path: await getYtDlpCookiesPath(),
        };
      }
    } catch {}
  }

  return {
    configured: false,
    source: "none",
  };
}

async function ytDumpJsonWithClient(videoId: string, client: string): Promise<YtDlpDump> {
  const cookiesPath = await getYtDlpCookiesPath();
  const args = [
    "--extractor-args", `youtube:player_client=${client}`,
    "--dump-json",
    "--no-download",
    "--no-playlist",
    "--no-warnings",
    "--no-check-certificates",
    "--no-cache-dir",
    "--extractor-retries", "3",
    "--socket-timeout", "30",
  ];

  if (cookiesPath) {
    args.push("--cookies", cookiesPath);
  }

  args.push(`https://www.youtube.com/watch?v=${videoId}`);

  return new Promise((resolve, reject) => {
    const proc = spawnYtDlp(args, { stdio: ["ignore", "pipe", "pipe"], timeout: 60000 });

    const stdoutChunks: Buffer[] = [];
    let stderr = "";
    const stdout = proc.stdout;
    const stderrStream = proc.stderr;

    if (!stdout || !stderrStream) {
      reject(new Error("yt-dlp did not expose stdout/stderr pipes"));
      return;
    }

    stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    stderrStream.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on("close", (code) => {
      if (code !== 0) {
        const error = new Error(stderr.trim() || `yt-dlp exited with code ${code}`);
        (error as Error & { isBotBlock?: boolean }).isBotBlock = isBotDetectionError(stderr);
        reject(error);
        return;
      }

      try {
        const parsed = JSON.parse(Buffer.concat(stdoutChunks).toString()) as YtDlpDump;
        resolve(parsed);
      } catch {
        reject(new Error("Failed to parse yt-dlp JSON output"));
      }
    });

    proc.on("error", reject);
  });
}

async function resolveMediaWithYtdlCore(videoId: string, quality: NormalizedQuality): Promise<ResolvedMedia> {
  const info = await ytdl.getInfo(`https://www.youtube.com/watch?v=${videoId}`) as YtdlVideoInfo;
  const streams = parseYtdlStreams(info.formats || []);
  const hlsManifestUrl = info.player_response?.streamingData?.hlsManifestUrl;
  const playback = pickPlaybackVariant(streams, quality, hlsManifestUrl);
  const thumbnails = info.videoDetails?.thumbnails || [];

  if (!playback) {
    throw new Error("No playable media found");
  }

  return {
    videoId,
    title: info.videoDetails?.title,
    channelName: info.videoDetails?.author?.name,
    lengthSeconds: info.videoDetails?.lengthSeconds
      ? Number.parseInt(info.videoDetails.lengthSeconds, 10)
      : undefined,
    thumbnail: thumbnails[thumbnails.length - 1]?.url,
    playback,
    download: pickDownloadVariant(streams, quality),
  };
}

async function resolveMediaWithYtDlp(videoId: string, quality: NormalizedQuality): Promise<ResolvedMedia> {
  let lastError: Error | null = null;

  for (const client of PLAYER_CLIENTS) {
    try {
      const data = await ytDumpJsonWithClient(videoId, client);
      const streams = parseStreams(data.formats || []);
      const hlsManifestUrl = data.formats?.find((format) => format.manifest_url)?.manifest_url || data.manifest_url;
      const playback = pickPlaybackVariant(streams, quality, hlsManifestUrl);

      if (!playback) {
        throw new Error("No playable media found");
      }

      return {
        videoId,
        title: data.title,
        channelName: data.uploader || data.channel,
        lengthSeconds: data.duration,
        thumbnail: selectThumbnail(data),
        playback,
        download: pickDownloadVariant(streams, quality),
      };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      const maybeBotBlock = (error as Error & { isBotBlock?: boolean }).isBotBlock;
      if (maybeBotBlock) {
        continue;
      }
    }
  }

  throw lastError || new Error("All player clients failed");
}

export async function resolveMedia(videoId: string, quality?: string): Promise<ResolvedMedia> {
  const normalizedQuality = normalizeQuality(quality);
  const resolvers = [
    ["yt-dlp", resolveMediaWithYtDlp],
    ["ytdl-core", resolveMediaWithYtdlCore],
    ["youtubei", resolveMediaWithInnertube],
  ] as const;

  let lastError: unknown = null;
  const attempts: ResolverDebugAttempt[] = [];

  for (const [name, resolver] of resolvers) {
    try {
      const result = await resolver(videoId, normalizedQuality);
      attempts.push({ resolver: name, ok: true });
      return result;
    } catch (error) {
      lastError = error;
      attempts.push({
        resolver: name,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const message = lastError instanceof Error ? lastError.message : "No playable media found";
  throw new ResolveMediaError(message, attempts);
}
