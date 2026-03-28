import { Router } from "express";
import { ResolveMediaError, resolveMedia, VIDEO_ID_RE } from "../lib/resolver";

const router = Router();

function isValidVideoId(videoId: string | undefined): videoId is string {
  return !!videoId && VIDEO_ID_RE.test(videoId);
}

router.get("/resolve/:videoId", async (req, res) => {
  const { videoId } = req.params;
  if (!isValidVideoId(videoId)) {
    res.status(400).json({ error: "Invalid video ID" });
    return;
  }

  const quality = typeof req.query.quality === "string" ? req.query.quality : undefined;
  const debug = req.query.debug === "1";

  try {
    const result = await resolveMedia(videoId, quality);
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    res.json(result);
  } catch (error) {
    console.error("[resolve] Failed to resolve media:", error);
    if (debug && error instanceof ResolveMediaError) {
      res.status(502).json({
        error: error.message,
        attempts: error.attempts,
      });
      return;
    }

    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

router.get("/download-direct/:videoId", async (req, res) => {
  const { videoId } = req.params;
  if (!isValidVideoId(videoId)) {
    res.status(400).json({ error: "Invalid video ID" });
    return;
  }

  const quality = typeof req.query.quality === "string" ? req.query.quality : undefined;

  try {
    const result = await resolveMedia(videoId, quality);
    const downloadVariant = result.download
      ?? (result.playback.contentType === "hls" ? undefined : result.playback);

    if (!downloadVariant) {
      res.status(409).json({ error: "No direct download variant is available for this video." });
      return;
    }

    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    res.redirect(302, downloadVariant.url);
  } catch (error) {
    console.error("[download-direct] Failed to resolve download:", error);
    if (error instanceof ResolveMediaError) {
      res.status(502).json({
        error: error.message,
        attempts: error.attempts,
      });
      return;
    }

    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

export default router;
