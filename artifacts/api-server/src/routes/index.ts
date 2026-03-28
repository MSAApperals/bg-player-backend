import { Router, type IRouter } from "express";
import healthRouter from "./health";
import playlistRouter from "./playlist";
import adminRouter from "./admin";
import resolveRouter from "./resolve";
import legacyRouter from "./legacy";

const router: IRouter = Router();

router.use(healthRouter);
router.use(playlistRouter);
router.use(adminRouter);
router.use(resolveRouter);
router.use(legacyRouter);

export default router;
