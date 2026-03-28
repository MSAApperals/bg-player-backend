import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import esbuildPluginPino from "esbuild-plugin-pino";
import { copyFile, chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";

// Plugins (e.g. 'esbuild-plugin-pino') may use `require` to resolve dependencies
globalThis.require = createRequire(import.meta.url);

const artifactDir = path.dirname(fileURLToPath(import.meta.url));
const YT_DLP_DOWNLOADS = {
  win32: "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe",
  linux: "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux",
  darwin: "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos",
};
const ytDlpTargetPlatform = process.env.YT_DLP_TARGET_PLATFORM || process.platform;

function getBundledBinaryName(baseName, platform) {
  return platform === "win32" ? `${baseName}.exe` : baseName;
}

async function ensureYtDlpBinary() {
  const binaryUrl = YT_DLP_DOWNLOADS[ytDlpTargetPlatform];
  if (!binaryUrl) {
    throw new Error(`Unsupported platform for yt-dlp auto-download: ${ytDlpTargetPlatform}`);
  }

  const localBinDir = path.resolve(artifactDir, ".local/bin");
  const binaryName = getBundledBinaryName("yt-dlp", ytDlpTargetPlatform);
  const binaryPath = path.join(localBinDir, binaryName);

  try {
    await chmod(binaryPath, 0o755);
    return binaryPath;
  } catch {}

  const response = await fetch(binaryUrl, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`Failed to download yt-dlp from ${binaryUrl}: ${response.status} ${response.statusText}`);
  }

  const body = await response.arrayBuffer();
  await mkdir(localBinDir, { recursive: true });
  await writeFile(binaryPath, Buffer.from(body));
  if (ytDlpTargetPlatform !== "win32") {
    await chmod(binaryPath, 0o755);
  }
  return binaryPath;
}

async function findCookiesFile() {
  const candidates = [
    path.resolve(artifactDir, ".secrets/youtube-cookies.txt"),
    path.resolve(artifactDir, "www_youtube_com_cookies.txt"),
  ];

  for (const candidate of candidates) {
    try {
      const contents = await readFile(candidate, "utf8");
      if (contents.trim()) {
        return candidate;
      }
    } catch {}
  }

  return null;
}

async function buildAll() {
  const distDir = path.resolve(artifactDir, "dist");
  await rm(distDir, { recursive: true, force: true });
  const ytDlpBinaryPath = await ensureYtDlpBinary();
  const cookiesFilePath = await findCookiesFile();

  await esbuild({
    entryPoints: [
      path.resolve(artifactDir, "src/index.ts"),
      path.resolve(artifactDir, "src/vercel.ts"),
    ],
    platform: "node",
    bundle: true,
    format: "esm",
    outdir: distDir,
    outExtension: { ".js": ".mjs" },
    logLevel: "info",
    // Some packages may not be bundleable, so we externalize them, we can add more here as needed.
    // Some of the packages below may not be imported or installed, but we're adding them in case they are in the future.
    // Examples of unbundleable packages:
    // - uses native modules and loads them dynamically (e.g. sharp)
    // - use path traversal to read files (e.g. @google-cloud/secret-manager loads sibling .proto files)
    external: [
      "*.node",
      "sharp",
      "better-sqlite3",
      "sqlite3",
      "canvas",
      "bcrypt",
      "argon2",
      "fsevents",
      "re2",
      "farmhash",
      "xxhash-addon",
      "bufferutil",
      "utf-8-validate",
      "ssh2",
      "cpu-features",
      "dtrace-provider",
      "isolated-vm",
      "lightningcss",
      "pg-native",
      "oracledb",
      "mongodb-client-encryption",
      "nodemailer",
      "handlebars",
      "knex",
      "typeorm",
      "protobufjs",
      "onnxruntime-node",
      "@tensorflow/*",
      "@prisma/client",
      "@mikro-orm/*",
      "@grpc/*",
      "@swc/*",
      "@aws-sdk/*",
      "@azure/*",
      "@opentelemetry/*",
      "@google-cloud/*",
      "@google/*",
      "googleapis",
      "firebase-admin",
      "@parcel/watcher",
      "@sentry/profiling-node",
      "@tree-sitter/*",
      "aws-sdk",
      "classic-level",
      "dd-trace",
      "ffi-napi",
      "grpc",
      "hiredis",
      "kerberos",
      "leveldown",
      "miniflare",
      "mysql2",
      "newrelic",
      "odbc",
      "piscina",
      "realm",
      "ref-napi",
      "rocksdb",
      "sass-embedded",
      "sequelize",
      "serialport",
      "snappy",
      "tinypool",
      "usb",
      "workerd",
      "wrangler",
      "zeromq",
      "zeromq-prebuilt",
      "playwright",
      "puppeteer",
      "puppeteer-core",
      "electron",
    ],
    sourcemap: "linked",
    plugins: [
      // pino relies on workers to handle logging, instead of externalizing it we use a plugin to handle it
      esbuildPluginPino({ transports: ["pino-pretty"] })
    ],
    // Make sure packages that are cjs only (e.g. express) but are bundled continue to work in our esm output file
    banner: {
      js: `import { createRequire as __bannerCrReq } from 'node:module';
import __bannerPath from 'node:path';
import __bannerUrl from 'node:url';

globalThis.require = __bannerCrReq(import.meta.url);
globalThis.__filename = __bannerUrl.fileURLToPath(import.meta.url);
globalThis.__dirname = __bannerPath.dirname(globalThis.__filename);
    `,
    },
  });

  const runtimeBinDir = path.resolve(distDir, "bin");
  await mkdir(runtimeBinDir, { recursive: true });
  const runtimeYtDlpPath = path.join(runtimeBinDir, path.basename(ytDlpBinaryPath));
  await copyFile(ytDlpBinaryPath, runtimeYtDlpPath);
  if (ytDlpTargetPlatform !== "win32") {
    await chmod(runtimeYtDlpPath, 0o755);
  }

  if (cookiesFilePath) {
    const runtimeAuthDir = path.resolve(distDir, "auth");
    await mkdir(runtimeAuthDir, { recursive: true });
    await copyFile(cookiesFilePath, path.join(runtimeAuthDir, "youtube-cookies.txt"));
  }
}

buildAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
