import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import { telemetryMiddleware } from "./lib/telemetry";
import testerRouter from "./routes/tester";

const app: Express = express();

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(telemetryMiddleware);
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(testerRouter);
app.use("/api", router);

app.get("/", (_req, res) => {
  res.json({ status: "ok", app: "youtube-player-api" });
});

export default app;
