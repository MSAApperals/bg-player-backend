import app from "./app";
import { logger } from "./lib/logger";
import { getYtDlpRuntimeInfo } from "./lib/binaries";
import { getYtDlpAuthInfo } from "./lib/resolver";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

async function logRuntimeDiagnostics() {
  try {
    const [ytDlp, auth] = await Promise.all([
      getYtDlpRuntimeInfo(),
      getYtDlpAuthInfo(),
    ]);

    logger.info({ ytDlp, auth }, "Runtime tooling ready");
  } catch (err) {
    logger.warn({ err }, "Failed to inspect runtime tooling");
  }
}

app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");
  void logRuntimeDiagnostics();
});
