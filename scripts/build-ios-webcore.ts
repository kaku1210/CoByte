// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Standalone iOS WebCore build & hygiene verification script.
/* oxlint-disable cobyte/no-global-process-runtime -- Standalone CLI build script outside Effect runtime. */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const MAX_WEBCORE_BYTES = 1_572_864;
const FORBIDDEN_TOKENS = ["@betteroffice", "pdfjs-dist", "sql.js"] as const;

interface WebCoreManifest {
  readonly schemaVersion: number;
  readonly entry: string;
  readonly format?: string;
  readonly totalSizeBytes: number;
  readonly maxSizeBytes?: number;
  readonly forbiddenPackagesExcluded?: ReadonlyArray<string>;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly sizeBytes: number;
    readonly sha256: string;
  }>;
}

function resolveVitePlusBin(repoRoot: string): { readonly cmd: string; readonly args: string[] } {
  const winCmd = NodePath.join(repoRoot, "node_modules", ".bin", "vp.cmd");
  const unixBin = NodePath.join(repoRoot, "node_modules", ".bin", "vp");
  if (process.platform === "win32" && NodeFS.existsSync(winCmd)) {
    return { cmd: "cmd.exe", args: ["/c", winCmd] };
  }
  if (NodeFS.existsSync(unixBin)) {
    return { cmd: unixBin, args: [] };
  }
  return { cmd: "vp", args: [] };
}

function runVitePlus(
  repoRoot: string,
  cwd: string,
  subArgs: ReadonlyArray<string>,
  extraEnv?: NodeJS.ProcessEnv,
): void {
  const { cmd, args } = resolveVitePlusBin(repoRoot);
  const result = NodeChildProcess.spawnSync(cmd, [...args, ...subArgs], {
    cwd,
    stdio: "inherit",
    env: {
      ...process.env,
      ...extraEnv,
    },
  });
  if (result.error) {
    throw new Error(`Failed to spawn Vite+ (${subArgs.join(" ")}): ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `Vite+ command "${subArgs.join(" ")}" failed with exit code ${result.status ?? 1}.`,
    );
  }
}

function isFormattedCleanly(repoRoot: string, relPath: string): boolean {
  const { cmd, args } = resolveVitePlusBin(repoRoot);
  const result = NodeChildProcess.spawnSync(cmd, [...args, "fmt", relPath, "--check"], {
    cwd: repoRoot,
    stdio: "ignore",
    env: process.env,
  });
  return result.status === 0;
}

function formatUntilStable(repoRoot: string, relPath: string, maxPasses = 4): void {
  for (let pass = 1; pass <= maxPasses; pass += 1) {
    runVitePlus(repoRoot, repoRoot, ["fmt", relPath]);
    if (isFormattedCleanly(repoRoot, relPath)) {
      return;
    }
  }
  throw new Error(
    `Formatter did not reach a fixed point for ${relPath} after ${maxPasses} passes.`,
  );
}

function writeFormattedManifest(outputDir: string): WebCoreManifest {
  const htmlPath = NodePath.join(outputDir, "ios-embed.html");
  const manifestPath = NodePath.join(outputDir, "manifest.json");
  if (!NodeFS.existsSync(htmlPath)) {
    throw new Error(`Missing built entry after format: ${htmlPath}`);
  }

  const content = NodeFS.readFileSync(htmlPath);
  const sizeBytes = content.byteLength;
  if (sizeBytes >= MAX_WEBCORE_BYTES) {
    throw new Error(
      `Formatted iOS WebCore bundle (${sizeBytes} bytes) exceeds 1.5 MiB limit (${MAX_WEBCORE_BYTES} bytes).`,
    );
  }

  const sha256 = NodeCrypto.createHash("sha256").update(content).digest("hex");
  const manifest: WebCoreManifest = {
    schemaVersion: 1,
    entry: "ios-embed.html",
    format: "self-contained-html",
    totalSizeBytes: sizeBytes,
    maxSizeBytes: MAX_WEBCORE_BYTES,
    forbiddenPackagesExcluded: [...FORBIDDEN_TOKENS],
    files: [
      {
        path: "ios-embed.html",
        sizeBytes,
        sha256,
      },
    ],
  };

  NodeFS.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
}

function verifyBuiltWebCore(outputDir: string): WebCoreManifest {
  const htmlPath = NodePath.join(outputDir, "ios-embed.html");
  const manifestPath = NodePath.join(outputDir, "manifest.json");
  if (!NodeFS.existsSync(htmlPath)) {
    throw new Error(`Missing built entry: ${htmlPath}`);
  }
  if (!NodeFS.existsSync(manifestPath)) {
    throw new Error(`Missing manifest: ${manifestPath}`);
  }

  const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as WebCoreManifest;
  if (
    manifest.entry !== "ios-embed.html" ||
    !Array.isArray(manifest.files) ||
    manifest.files.length === 0 ||
    !manifest.files.some((entry) => entry.path === manifest.entry)
  ) {
    throw new Error("Invalid WebCore manifest structure.");
  }

  let totalBytes = 0;
  for (const entry of manifest.files) {
    const absFile = NodePath.join(outputDir, entry.path);
    if (!NodeFS.existsSync(absFile)) {
      throw new Error(`Manifest references missing file: ${entry.path}`);
    }
    const content = NodeFS.readFileSync(absFile);
    if (content.byteLength !== entry.sizeBytes) {
      throw new Error(
        `Size mismatch for ${entry.path}: manifest expects ${entry.sizeBytes} bytes, disk has ${content.byteLength} bytes`,
      );
    }
    totalBytes += content.byteLength;
    const digest = NodeCrypto.createHash("sha256").update(content).digest("hex");
    if (digest !== entry.sha256) {
      throw new Error(
        `SHA-256 mismatch for ${entry.path}: expected ${entry.sha256}, got ${digest}`,
      );
    }
  }

  if (totalBytes !== manifest.totalSizeBytes) {
    throw new Error(
      `Total size mismatch in manifest.json: expected ${manifest.totalSizeBytes} bytes, computed ${totalBytes} bytes`,
    );
  }

  if (totalBytes >= MAX_WEBCORE_BYTES) {
    throw new Error(`iOS WebCore bundle (${totalBytes} bytes) exceeds 1.5 MiB limit.`);
  }

  const htmlText = NodeFS.readFileSync(htmlPath, "utf8");
  for (const forbidden of FORBIDDEN_TOKENS) {
    if (htmlText.includes(forbidden)) {
      throw new Error(`Forbidden heavy dependency marker "${forbidden}" found in ios-embed.html.`);
    }
  }

  return manifest;
}

function main(): void {
  const cliArgs = process.argv.slice(2);
  const verifyOnly = cliArgs.includes("--verify");
  const unknownArgs = cliArgs.filter((arg) => arg !== "--verify");
  if (unknownArgs.length > 0) {
    console.error(`[build-ios-webcore] Unknown argument(s): ${unknownArgs.join(", ")}`);
    process.exit(1);
  }

  const repoRoot = NodePath.resolve(import.meta.dirname, "..");
  const webDir = NodePath.join(repoRoot, "apps", "web");
  const outputDir = NodePath.join(
    repoRoot,
    "ios",
    "Sources",
    "CoBytePluginUI",
    "Resources",
    "WebCore",
  );

  if (verifyOnly) {
    try {
      const manifest = verifyBuiltWebCore(outputDir);
      const kib = (manifest.totalSizeBytes / 1024).toFixed(1);
      console.log(
        `[build-ios-webcore] VERIFY PASS: ${manifest.entry} (${manifest.totalSizeBytes} bytes / ${kib} KiB, sha256=${manifest.files[0]?.sha256.slice(0, 12)}...) matches manifest.json`,
      );
      return;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`[build-ios-webcore] VERIFY FAILED: ${detail}`);
      process.exit(1);
    }
  }

  try {
    console.log("[build-ios-webcore] Building isolated iOS WebCore workbench bundle...");
    runVitePlus(repoRoot, webDir, ["build", "--config", "vite.ios-embed.config.ts"], {
      NODE_ENV: "production",
    });

    const relHtmlPath = NodePath.relative(repoRoot, NodePath.join(outputDir, "ios-embed.html"));
    const relManifestPath = NodePath.relative(repoRoot, NodePath.join(outputDir, "manifest.json"));

    console.log("[build-ios-webcore] Formatting ios-embed.html until fixed point...");
    formatUntilStable(repoRoot, relHtmlPath);

    writeFormattedManifest(outputDir);

    console.log("[build-ios-webcore] Formatting manifest.json and verifying idempotence...");
    formatUntilStable(repoRoot, relManifestPath);
    runVitePlus(repoRoot, repoRoot, ["fmt", relHtmlPath, relManifestPath, "--check"]);

    const manifest = verifyBuiltWebCore(outputDir);
    const kib = (manifest.totalSizeBytes / 1024).toFixed(1);
    console.log(
      `[build-ios-webcore] PASS: ${manifest.entry} (${manifest.totalSizeBytes} bytes / ${kib} KiB, sha256=${manifest.files[0]?.sha256.slice(0, 12)}...) written to ${NodePath.relative(repoRoot, outputDir)}`,
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`[build-ios-webcore] FAILED: ${detail}`);
    process.exit(1);
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main();
}
