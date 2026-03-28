import path from "path";
import { existsSync } from "fs";
import { execFile, spawn, type SpawnOptions } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

type BinarySource = "env" | "bundled" | "system";

interface BinaryResolution {
  path: string;
  source: BinarySource;
}

function localBinaryName(baseName: string): string {
  return process.platform === "win32" ? `${baseName}.exe` : baseName;
}

function getBinSearchDirs(): string[] {
  return [
    path.resolve(__dirname, "bin"),
    path.resolve(process.cwd(), "dist/bin"),
  ];
}

function resolveBinary(
  envName: string,
  baseName: string,
  options: { requireBundledInProduction?: boolean } = {},
): BinaryResolution {
  const explicit = process.env[envName];
  if (explicit) {
    return { path: explicit, source: "env" };
  }

  for (const dir of getBinSearchDirs()) {
    const localPath = path.join(dir, localBinaryName(baseName));
    if (existsSync(localPath)) {
      return { path: localPath, source: "bundled" };
    }
  }

  if (options.requireBundledInProduction && process.env.NODE_ENV === "production") {
    throw new Error(
      `Bundled ${baseName} binary is required in production but was not found in ${getBinSearchDirs().join(", ")}`,
    );
  }

  return { path: baseName, source: "system" };
}

const ytDlpResolution = resolveBinary("YT_DLP_BIN", "yt-dlp", {
  requireBundledInProduction: true,
});
const ffmpegResolution = resolveBinary("FFMPEG_BIN", "ffmpeg");
const ffprobeResolution = resolveBinary("FFPROBE_BIN", "ffprobe");

export const ytDlpBin = ytDlpResolution.path;
export const ffmpegBin = ffmpegResolution.path;
export const ffprobeBin = ffprobeResolution.path;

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

async function getBinaryVersion(binaryPath: string): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ["--version"], {
      env: withLocalBinEnv(),
      timeout: 15_000,
      windowsHide: true,
    });
    const output = `${stdout || ""}${stderr || ""}`.trim();
    return output || undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function getYtDlpRuntimeInfo() {
  return {
    path: ytDlpResolution.path,
    source: ytDlpResolution.source,
    binDirs: getBinSearchDirs().filter((dir) => existsSync(dir)),
    version: await getBinaryVersion(ytDlpResolution.path),
  };
}
