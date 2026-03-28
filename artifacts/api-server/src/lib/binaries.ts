import path from "path";
import { existsSync } from "fs";
import { spawn, type SpawnOptions } from "child_process";

const LOCAL_BIN_DIR = path.resolve(__dirname, "../../../../.local/bin");

function localBinaryName(baseName: string): string {
  return process.platform === "win32" ? `${baseName}.exe` : baseName;
}

function resolveBinary(envName: string, baseName: string): string {
  const explicit = process.env[envName];
  if (explicit) return explicit;

  const localPath = path.join(LOCAL_BIN_DIR, localBinaryName(baseName));
  if (existsSync(localPath)) return localPath;

  return baseName;
}

export const ytDlpBin = resolveBinary("YT_DLP_BIN", "yt-dlp");
export const ffmpegBin = resolveBinary("FFMPEG_BIN", "ffmpeg");
export const ffprobeBin = resolveBinary("FFPROBE_BIN", "ffprobe");

export function withLocalBinEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (!existsSync(LOCAL_BIN_DIR)) return { ...env };

  return {
    ...env,
    PATH: `${LOCAL_BIN_DIR}${path.delimiter}${env.PATH ?? process.env.PATH ?? ""}`,
  };
}

export function spawnYtDlp(args: string[], options: SpawnOptions = {}) {
  return spawn(ytDlpBin, args, {
    ...options,
    env: withLocalBinEnv(
      options.env ? { ...process.env, ...options.env } : process.env,
    ),
  });
}
