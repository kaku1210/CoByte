// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Standalone iOS WebCore build & hygiene verification script.
/* oxlint-disable cobyte/no-global-process-runtime -- Standalone CLI build script outside Effect runtime. */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const MAX_WEBCORE_BYTES = 1_572_864;
const FORBIDDEN_TOKENS = ["@betteroffice/", "pdfjs-dist", "sql.js"] as const;

interface WebCoreManifest {
  readonly schemaVersion: number;
  readonly entry: string;
  readonly totalSizeBytes: number;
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
    manifest.files.length === 0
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
    totalBytes += content.byteLength;
    const digest = NodeCrypto.createHash("sha256").update(content).digest("hex");
    if (digest !== entry.sha256) {
      throw new Error(
        `SHA-256 mismatch for ${entry.path}: expected ${entry.sha256}, got ${digest}`,
      );
    }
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
  const { cmd, args } = resolveVitePlusBin(repoRoot);

  console.log("[build-ios-webcore] Building isolated iOS WebCore workbench bundle...");
  const result = NodeChildProcess.spawnSync(
    cmd,
    [...args, "build", "--config", "vite.ios-embed.config.ts"],
    {
      cwd: webDir,
      stdio: "inherit",
      env: {
        ...process.env,
        NODE_ENV: "production",
      },
    },
  );

  if (result.status !== 0) {
    console.error(`[build-ios-webcore] Build failed with exit code ${result.status ?? 1}.`);
    process.exit(result.status ?? 1);
  }

  const manifest = verifyBuiltWebCore(outputDir);
  const kib = (manifest.totalSizeBytes / 1024).toFixed(1);
  console.log(
    `[build-ios-webcore] PASS: ${manifest.entry} (${kib} KiB, sha256=${manifest.files[0]?.sha256.slice(0, 12)}...) written to ${NodePath.relative(repoRoot, outputDir)}`,
  );
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main();
}
