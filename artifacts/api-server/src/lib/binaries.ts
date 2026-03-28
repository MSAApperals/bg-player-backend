import path from "path";
import { existsSync } from "fs";
import { spawn, type SpawnOptions } from "child_process";

function localBinaryName(baseName: string): string {
  return process.platform === "win32" ? `${baseName}.exe` : baseName;
}

function getBinSearchDirs(): string[] {
  return [
    path.resolve(__dirname, "bin"),
    path.resolve(process.cwd(), "dist/bin"),
  ];
}

function resolveBinary(envName: string, baseName: string): string {
  const explicit = process.env[envName];
  if (explicit) return explicit;

  for (const dir of getBinSearchDirs()) {
    const localPath = path.join(dir, localBinaryName(baseName));
    if (existsSync(localPath)) {
      return localPath;
    }
  }

  return baseName;
}

export const ytDlpBin = resolveBinary("YT_DLP_BIN", "yt-dlp");
export const ffmpegBin = resolveBinary("FFMPEG_BIN", "ffmpeg");
export const ffprobeBin = resolveBinary("FFPROBE_BIN", "ffprobe");

export function withLocalBinEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const binDirs = getBinSearchDirs().filter((dir) => existsSync(dir));
  if (binDirs.length === 0) return { ...env };

  return {
    ...env,
    PATH: `${binDirs.join(path.delimiter)}${path.delimiter}${env.PATH ?? process.env.PATH ?? ""}`,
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
