import { Router } from "express";
import { spawnYtDlp } from "../lib/binaries";

const router = Router();
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]+$/;
const YT_API_KEY = process.env.GOOGLE_API_KEY || "";
const YT_BASE = "https://www.googleapis.com/youtube/v3";

interface PlaylistVideo {
  videoId: string;
  title: string;
  channelName: string;
  thumbnail: string;
  duration: number | null;
}

interface PlaylistResult {
  playlistId: string;
  title: string;
  channelName: string;
  videoCount: number;
  videos: PlaylistVideo[];
}

async function fetchPlaylistViaApi(playlistId: string): Promise<PlaylistResult> {
  if (!YT_API_KEY) throw new Error("No API key");

  const plRes = await fetch(
    `${YT_BASE}/playlists?${new URLSearchParams({
      part: "snippet,contentDetails",
      id: playlistId,
      maxResults: "1",
      key: YT_API_KEY,
    })}`
  );
  if (!plRes.ok) throw new Error(`YouTube API error ${plRes.status}`);
  const plData = (await plRes.json()) as any;
  const pl = plData.items?.[0];
  if (!pl) throw new Error("Not found");

  const title = pl.snippet?.title || "Imported Playlist";
  const channelName = pl.snippet?.channelTitle || "YouTube";

  const videos: PlaylistVideo[] = [];
  let pageToken: string | undefined;

  do {
    const params: Record<string, string> = {
      part: "snippet,contentDetails",
      playlistId,
      maxResults: "50",
      key: YT_API_KEY,
    };
    if (pageToken) params.pageToken = pageToken;

    const itemsRes = await fetch(`${YT_BASE}/playlistItems?${new URLSearchParams(params)}`);
    if (!itemsRes.ok) throw new Error(`API error ${itemsRes.status}`);
    const data = (await itemsRes.json()) as any;

    for (const item of data.items || []) {
      const videoId = item.contentDetails?.videoId || item.snippet?.resourceId?.videoId;
      if (!videoId) continue;
      if (item.snippet?.title === "Private video" || item.snippet?.title === "Deleted video") continue;
      videos.push({
        videoId,
        title: item.snippet?.title || videoId,
        channelName: item.snippet?.videoOwnerChannelTitle || channelName,
        thumbnail:
          item.snippet?.thumbnails?.medium?.url ||
          `https://img.youtube.com/vi/${videoId}/mqdefault.jpg`,
        duration: null,
      });
    }
    pageToken = data.nextPageToken;
  } while (pageToken);

  if (!videos.length) throw new Error("Empty playlist");

  return { playlistId, title, channelName, videoCount: videos.length, videos };
}

function runYtDlp(args: string[], timeoutMs = 30000): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawnYtDlp(args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let killed = false;
    const stdoutStream = proc.stdout;
    const stderrStream = proc.stderr;

    if (!stdoutStream || !stderrStream) {
      reject(new Error("yt-dlp did not expose stdout/stderr pipes"));
      return;
    }

    const timer = setTimeout(() => {
      killed = true;
      proc.kill("SIGTERM");
      reject(new Error("Playlist fetch timed out. Try a smaller playlist."));
    }, timeoutMs);
    stdoutStream.on("data", (d: Buffer) => { stdout += d.toString(); });
    stderrStream.on("data", (d: Buffer) => { stderr += d.toString(); });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (killed) return;
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || `yt-dlp exited with code ${code}`));
    });
    proc.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

async function fetchPlaylistViaYtDlp(playlistId: string): Promise<PlaylistResult> {
  const url = `https://www.youtube.com/playlist?list=${playlistId}`;
  const raw = await runYtDlp([
    "--flat-playlist",
    "--dump-json",
    "--no-warnings",
    "--extractor-args", "youtube:lang=en",
    url,
  ]);

  const lines = raw.trim().split("\n").filter(Boolean);
  if (lines.length === 0) throw new Error("Playlist is empty or not found.");

  const videos: PlaylistVideo[] = [];
  let playlistTitle = "Imported Playlist";
  let playlistChannel = "YouTube";

  for (const line of lines) {
    try {
      const item = JSON.parse(line);
      const videoId = item.id || item.url;
      if (!videoId) continue;

      if (item.playlist_title) playlistTitle = item.playlist_title;
      if (item.playlist_uploader || item.channel || item.uploader) {
        playlistChannel = item.playlist_uploader || item.channel || item.uploader;
      }

      videos.push({
        videoId,
        title: item.title || `Video ${videoId}`,
        channelName: item.channel || item.uploader || playlistChannel,
        thumbnail: item.thumbnails?.[item.thumbnails.length - 1]?.url ||
          `https://img.youtube.com/vi/${videoId}/mqdefault.jpg`,
        duration: item.duration || null,
      });
    } catch {}
  }

  if (videos.length === 0) throw new Error("No videos found.");

  return { playlistId, title: playlistTitle, channelName: playlistChannel, videoCount: videos.length, videos };
}

router.get("/playlist/:playlistId", async (req, res) => {
  const { playlistId } = req.params;
  if (!PLAYLIST_ID_RE.test(playlistId)) {
    res.status(400).json({ error: "Invalid playlist ID" });
    return;
  }

  try {
    const result = await fetchPlaylistViaApi(playlistId);
    res.json(result);
    return;
  } catch {}

  try {
    const result = await fetchPlaylistViaYtDlp(playlistId);
    res.json(result);
  } catch (err: any) {
    const msg = err?.message || "Failed to fetch playlist";
    if (msg.includes("Private") || msg.includes("not available")) {
      res.status(403).json({ error: "This playlist is private or unavailable." });
    } else {
      res.status(500).json({ error: msg });
    }
  }
});

export default router;
