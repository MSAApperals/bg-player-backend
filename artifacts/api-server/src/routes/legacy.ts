import { Router, type Response } from "express";

const router = Router();

function respondGone(res: Response, replacement: string) {
  res.status(410).json({
    error: `This legacy endpoint has been removed. Use ${replacement} instead.`,
    deprecated: true,
    replacement,
  });
}

router.get("/stream/:videoId", (_req, res) => {
  respondGone(res, "/api/resolve/:videoId");
});

router.get("/extract/:videoId", (_req, res) => {
  respondGone(res, "/api/resolve/:videoId");
});

router.post("/download/:videoId", (_req, res) => {
  respondGone(res, "/api/resolve/:videoId");
});

router.get("/download/status/:videoId", (_req, res) => {
  respondGone(res, "/api/resolve/:videoId");
});

router.post("/download/cancel/:videoId", (_req, res) => {
  respondGone(res, "/api/resolve/:videoId");
});

router.get("/video/:videoId", (_req, res) => {
  respondGone(res, "/api/resolve/:videoId");
});

export default router;
