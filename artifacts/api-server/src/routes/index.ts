import { Router, type IRouter } from "express";
import healthRouter from "./health";
import streamRouter from "./stream";
import downloadRouter from "./download";
import playlistRouter from "./playlist";
import extractRouter from "./extract";
import adminRouter from "./admin";

const router: IRouter = Router();

router.use(healthRouter);
router.use(streamRouter);
router.use(downloadRouter);
router.use(playlistRouter);
router.use(extractRouter);
router.use(adminRouter);

export default router;
