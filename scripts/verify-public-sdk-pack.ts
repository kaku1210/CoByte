// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone CLI verification script for public SDK npm tarballs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { windowsSystemTar } from "./lib/windows-tar.ts";

interface ExportEntry {
  readonly types?: string;
  readonly import?: string;
}

interface WorkspacePackageJson {
  readonly name: string;
  readonly version: string;
  readonly private?: boolean;
  readonly description?: string;
  readonly license?: string;
  readonly homepage?: string;
  readonly bugs?: unknown;
  readonly repository?: unknown;
  readonly keywords?: ReadonlyArray<string>;
  readonly type?: string;
  readonly sideEffects?: boolean;
  readonly files?: ReadonlyArray<string>;
  readonly engines?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly publishConfig?: {
    readonly access?: string;
    readonly provenance?: boolean;
    readonly main?: string;
    readonly types?: string;
    readonly exports?: Readonly<Record<string, ExportEntry>>;
  };
  readonly cobytePublish?: {
    readonly publicName: string;
    readonly peerDependencies?: Readonly<Record<string, string>>;
  };
}

interface NpmPackJsonItem {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly filename: string;
  readonly size: number;
  readonly unpackedSize: number;
  readonly shasum: string;
  readonly integrity: string;
  readonly entryCount: number;
  readonly files: ReadonlyArray<{ readonly path: string; readonly size: number }>;
}

interface VerifiedPackageSummary {
  readonly workspaceDir: string;
  readonly publicName: string;
  readonly version: string;
  readonly tarballName: string;
  readonly tarballPath: string;
  readonly sizeBytes: number;
  readonly unpackedSizeBytes: number;
  readonly entryCount: number;
  readonly sha256: string;
  readonly files: ReadonlyArray<string>;
}

const TARGET_PACKAGES = [
  {
    workspaceDir: "packages/plugin-sdk",
    workspaceFilter: "@cobyte/plugin-sdk",
    expectedPublicName: "@cobyte-dev/plugin-sdk",
    forbidEffect: false,
  },
  {
    workspaceDir: "packages/plugin-ui-renderer",
    workspaceFilter: "@cobyte/plugin-ui-renderer",
    expectedPublicName: "@cobyte-dev/plugin-ui-renderer",
    forbidEffect: true,
  },
] as const;

const EFFECT_POLLUTION_RE =
  /(?:["'](?:effect(?:\/[^"']*)?|@effect\/[^"']+)["']|\bfrom\s+["']effect(?:\/|["']))/;
const TS_EXTENSION_RE = /(?:from|export\s+\*\s+from)\s+["']\.[^"']+\.ts["']/;

function parseCliArgs(argv: ReadonlyArray<string>): {
  readonly outputDir?: string | undefined;
  readonly versionOverride?: string | undefined;
  readonly skipBuild: boolean;
} {
  let outputDir: string | undefined;
  let versionOverride: string | undefined;
  let skipBuild = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--output-dir") {
      outputDir = argv[i + 1];
      i += 1;
    } else if (arg === "--version") {
      versionOverride = argv[i + 1];
      i += 1;
    } else if (arg === "--skip-build") {
      skipBuild = true;
    }
  }

  return { outputDir, versionOverride, skipBuild };
}

function withRepoBinPath(repoRoot: string): NodeJS.ProcessEnv {
  const binDir = NodePath.join(repoRoot, "node_modules", ".bin");
  const currentPath = process.env.PATH ?? process.env.Path ?? "";
  return {
    ...process.env,
    PATH: `${binDir}${NodePath.delimiter}${currentPath}`,
  };
}

// oxlint-disable-next-line cobyte/no-global-process-runtime -- Standalone CLI script runs outside Effect HostProcess runtime.
const IS_WINDOWS = NodeOS.platform() === "win32";

function runSyncOrThrow(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly viaCmdOnWin?: boolean;
  },
): string {
  const useCmd = IS_WINDOWS && options.viaCmdOnWin === true;
  const actualCommand = useCmd ? (process.env.ComSpec ?? "cmd.exe") : command;
  const actualArgs = useCmd ? ["/d", "/c", command, ...args] : [...args];
  const result = NodeChildProcess.spawnSync(actualCommand, actualArgs, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: "utf8",
    shell: false,
    maxBuffer: 32 * 1024 * 1024,
  });

  if (result.error) {
    throw new Error(`Failed to spawn "${command} ${args.join(" ")}": ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    throw new Error(
      `Command "${command} ${args.join(" ")}" exited with code ${result.status}.\n${detail}`,
    );
  }
  return result.stdout ?? "";
}

function resolveTarBin(): string {
  return IS_WINDOWS ? windowsSystemTar() : "tar";
}

function resolveNpmCommand(): { readonly command: string; readonly viaCmdOnWin: boolean } {
  return IS_WINDOWS
    ? { command: "npm.cmd", viaCmdOnWin: true }
    : { command: "npm", viaCmdOnWin: false };
}

function resolveVpCommand(): { readonly command: string; readonly viaCmdOnWin: boolean } {
  return IS_WINDOWS
    ? { command: "vp.cmd", viaCmdOnWin: true }
    : { command: "vp", viaCmdOnWin: false };
}

function resolveTscCommand(repoRoot: string): {
  readonly command: string;
  readonly argsPrefix: ReadonlyArray<string>;
} {
  const legacyTsc = NodePath.join(
    repoRoot,
    "scripts",
    "node_modules",
    "typescript-legacy",
    "bin",
    "tsc",
  );
  if (NodeFS.existsSync(legacyTsc)) {
    return { command: process.execPath, argsPrefix: [legacyTsc] };
  }
  const tsgoBin = NodePath.join(
    repoRoot,
    "node_modules",
    ".bin",
    IS_WINDOWS ? "effect-tsgo.cmd" : "effect-tsgo",
  );
  return { command: tsgoBin, argsPrefix: ["tsc"] };
}

function sha256File(filePath: string): string {
  return NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(filePath)).digest("hex");
}

function buildPublicManifest(
  pkg: WorkspacePackageJson,
  expectedPublicName: string,
  versionOverride?: string,
): Record<string, unknown> {
  const publicName = pkg.cobytePublish?.publicName;
  if (publicName !== expectedPublicName) {
    throw new Error(
      `Expected cobytePublish.publicName="${expectedPublicName}" in ${pkg.name}, got "${String(publicName)}".`,
    );
  }
  if (!pkg.publishConfig?.exports || !pkg.publishConfig.main || !pkg.publishConfig.types) {
    throw new Error(`Missing publishConfig.main/types/exports in ${pkg.name}.`);
  }

  const version = versionOverride?.trim() || pkg.version;
  const staged: Record<string, unknown> = {
    name: publicName,
    version,
    description: pkg.description,
    license: pkg.license,
    homepage: pkg.homepage,
    bugs: pkg.bugs,
    repository: pkg.repository,
    keywords: pkg.keywords,
    type: pkg.type ?? "module",
    sideEffects: pkg.sideEffects ?? false,
    main: pkg.publishConfig.main,
    types: pkg.publishConfig.types,
    exports: pkg.publishConfig.exports,
    files: pkg.files ?? ["dist", "README.md", "LICENSE"],
    publishConfig: {
      access: pkg.publishConfig.access ?? "public",
      provenance: pkg.publishConfig.provenance ?? true,
    },
    ...(pkg.cobytePublish?.peerDependencies
      ? { peerDependencies: pkg.cobytePublish.peerDependencies }
      : {}),
    ...(pkg.engines ? { engines: pkg.engines } : {}),
  };

  return staged;
}

function walkFiles(rootDir: string): ReadonlyArray<string> {
  const results: Array<string> = [];
  const visit = (dir: string): void => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath);
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
  };
  if (NodeFS.existsSync(rootDir)) {
    visit(rootDir);
  }
  return results;
}

function parseNpmPackJson(rawStdout: string): NpmPackJsonItem {
  const start = rawStdout.indexOf("[");
  const end = rawStdout.lastIndexOf("]");
  if (start < 0 || end < start) {
    throw new Error(`Could not locate JSON array in npm pack output:\n${rawStdout}`);
  }
  const parsed = JSON.parse(rawStdout.slice(start, end + 1)) as ReadonlyArray<NpmPackJsonItem>;
  const first = parsed[0];
  if (!first) {
    throw new Error("npm pack --json returned an empty array.");
  }
  return first;
}

function auditUnpackedTarball(input: {
  readonly unpackedPackageDir: string;
  readonly expectedPublicName: string;
  readonly forbidEffect: boolean;
  readonly expectedExports: Readonly<Record<string, ExportEntry>>;
}): void {
  const manifestPath = NodePath.join(input.unpackedPackageDir, "package.json");
  const rawManifest = NodeFS.readFileSync(manifestPath, "utf8");

  if (/\b(?:workspace|catalog):/.test(rawManifest)) {
    throw new Error(
      `Unpacked ${input.expectedPublicName}/package.json leaked workspace: or catalog: protocol.`,
    );
  }

  const parsed = JSON.parse(rawManifest) as Record<string, unknown>;
  if (parsed.name !== input.expectedPublicName) {
    throw new Error(
      `Expected unpacked package name "${input.expectedPublicName}", got "${String(parsed.name)}".`,
    );
  }
  if (parsed.private === true) {
    throw new Error(`Unpacked ${input.expectedPublicName}/package.json still has private: true.`);
  }

  for (const requiredFile of ["README.md", "LICENSE"]) {
    const filePath = NodePath.join(input.unpackedPackageDir, requiredFile);
    if (!NodeFS.existsSync(filePath) || NodeFS.statSync(filePath).size === 0) {
      throw new Error(`Unpacked ${input.expectedPublicName} is missing non-empty ${requiredFile}.`);
    }
  }

  for (const [subpath, target] of Object.entries(input.expectedExports)) {
    for (const kind of ["import", "types"] as const) {
      const relTarget = target[kind];
      if (!relTarget) {
        throw new Error(
          `Missing "${kind}" export target for "${subpath}" in ${input.expectedPublicName}.`,
        );
      }
      const absTarget = NodePath.resolve(input.unpackedPackageDir, relTarget);
      if (!NodeFS.existsSync(absTarget) || NodeFS.statSync(absTarget).size === 0) {
        throw new Error(
          `Export "${subpath}" (${kind} -> ${relTarget}) is missing or empty in unpacked ${input.expectedPublicName}.`,
        );
      }
    }
  }

  const allFiles = walkFiles(input.unpackedPackageDir);
  for (const filePath of allFiles) {
    const rel = NodePath.relative(input.unpackedPackageDir, filePath).replace(/\\/g, "/");
    if (rel.startsWith("src/") || /\.test\.[cm]?[jt]sx?$/.test(rel)) {
      throw new Error(
        `Unexpected source/test file "${rel}" packed into ${input.expectedPublicName}.`,
      );
    }
    if (rel.endsWith(".d.ts") || rel.endsWith(".js")) {
      const content = NodeFS.readFileSync(filePath, "utf8");
      if (TS_EXTENSION_RE.test(content)) {
        throw new Error(
          `Relative .ts specifier leaked into emitted file "${rel}" of ${input.expectedPublicName}.`,
        );
      }
      if (input.forbidEffect && EFFECT_POLLUTION_RE.test(content)) {
        throw new Error(
          `Forbidden effect/@effect reference detected in ${input.expectedPublicName}/${rel}.`,
        );
      }
    }
  }

  if (input.forbidEffect) {
    if (parsed.dependencies && Object.keys(parsed.dependencies as object).length > 0) {
      throw new Error(`${input.expectedPublicName} must have zero runtime dependencies.`);
    }
    if (parsed.peerDependencies && Object.keys(parsed.peerDependencies as object).length > 0) {
      throw new Error(`${input.expectedPublicName} must have zero peerDependencies.`);
    }
    if (EFFECT_POLLUTION_RE.test(rawManifest)) {
      throw new Error(
        `Forbidden effect/@effect reference detected in ${input.expectedPublicName}/package.json.`,
      );
    }
  }
}

function linkOrCopyEffect(repoRoot: string, targetNodeModules: string): void {
  const candidates = [
    NodePath.join(repoRoot, "packages", "plugin-sdk", "node_modules", "effect"),
    NodePath.join(repoRoot, "apps", "server", "node_modules", "effect"),
  ];
  const resolvedSource = candidates.find((candidate) => NodeFS.existsSync(candidate));
  if (!resolvedSource) {
    throw new Error("Could not locate installed `effect` package in workspace node_modules.");
  }
  const realEffectDir = NodeFS.realpathSync(resolvedSource);
  const dest = NodePath.join(targetNodeModules, "effect");
  NodeFS.mkdirSync(targetNodeModules, { recursive: true });
  NodeFS.symlinkSync(realEffectDir, dest, "junction");
}

function installPackedTarballsIntoNodeModules(
  tarBin: string,
  targetNodeModules: string,
  tarballs: ReadonlyArray<VerifiedPackageSummary>,
  scratchRoot: string,
): void {
  for (const item of tarballs) {
    const scopeDir = NodePath.join(targetNodeModules, ...item.publicName.split("/"));
    NodeFS.mkdirSync(NodePath.dirname(scopeDir), { recursive: true });
    const unpackDir = NodePath.join(
      scratchRoot,
      `install-${item.publicName.replace(/[^a-z0-9-]/gi, "_")}`,
    );
    NodeFS.mkdirSync(unpackDir, { recursive: true });
    runSyncOrThrow(tarBin, ["-xzf", item.tarballPath, "-C", unpackDir], { cwd: unpackDir });
    NodeFS.cpSync(NodePath.join(unpackDir, "package"), scopeDir, { recursive: true });
  }
}

function verifyExternalConsumerProject(input: {
  readonly repoRoot: string;
  readonly tarBin: string;
  readonly scratchRoot: string;
  readonly packages: ReadonlyArray<VerifiedPackageSummary>;
}): void {
  const consumerDir = NodePath.join(input.scratchRoot, "external-consumer");
  const nodeModulesDir = NodePath.join(consumerDir, "node_modules");
  NodeFS.mkdirSync(consumerDir, { recursive: true });

  installPackedTarballsIntoNodeModules(
    input.tarBin,
    nodeModulesDir,
    input.packages,
    NodePath.join(input.scratchRoot, "consumer-extract"),
  );
  linkOrCopyEffect(input.repoRoot, nodeModulesDir);

  NodeFS.writeFileSync(
    NodePath.join(consumerDir, "package.json"),
    `${JSON.stringify({ name: "external-cobyte-sdk-consumer", private: true, type: "module" }, null, 2)}\n`,
    "utf8",
  );
  NodeFS.writeFileSync(
    NodePath.join(consumerDir, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2023",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          verbatimModuleSyntax: true,
          skipLibCheck: true,
        },
        include: ["smoke.ts"],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const smokeTs = [
    'import * as Effect from "effect/Effect";',
    'import * as SdkRoot from "@cobyte-dev/plugin-sdk";',
    'import { decodePluginManifest, type CoBytePluginManifest } from "@cobyte-dev/plugin-sdk/manifest";',
    'import { isApiVersionCompatible, resolveHostPlatform } from "@cobyte-dev/plugin-sdk/registry";',
    'import { isValidRpcNamespace } from "@cobyte-dev/plugin-sdk/bridge";',
    'import { computeProfileKey } from "@cobyte-dev/plugin-sdk/cacheGuard";',
    'import { defineServerPlugin } from "@cobyte-dev/plugin-sdk/server";',
    'import type { LegacyImporterRuntime } from "@cobyte-dev/plugin-sdk/legacyImporter";',
    'import * as UiRoot from "@cobyte-dev/plugin-ui-renderer";',
    'import { FROZEN_PRIMITIVE_NAMES, type JsonNode } from "@cobyte-dev/plugin-ui-renderer/protocol";',
    'import { isValidSandboxEnvelope } from "@cobyte-dev/plugin-ui-renderer/sandboxBridge";',
    'import { buildPluginClientAssetUrl, computeSha256HexWeb, verifyUiModuleAssetSha256 } from "@cobyte-dev/plugin-ui-renderer/moduleProtocol";',
    "",
    "const manifestInput = {",
    '  id: "community.smoke",',
    '  name: "Smoke Test",',
    '  version: "0.1.0",',
    '  apiVersion: "1.0.0",',
    '  execution: "trusted-worker" as const,',
    '  trust: "community" as const,',
    '  permissions: { storage: "none" as const },',
    "};",
    "",
    "const manifest: CoBytePluginManifest = await Effect.runPromise(decodePluginManifest(manifestInput));",
    "const plugin = defineServerPlugin({ manifest, activate: () => Effect.void });",
    "const _legacyTypeRef: LegacyImporterRuntime | null = null;",
    "const node: JsonNode = {",
    "  t: FROZEN_PRIMITIVE_NAMES[0],",
    '  p: { gap: "md" },',
    '  c: [{ t: "Text", p: { i18n: "Hello" } }],',
    "};",
    "const payload = new TextEncoder().encode(JSON.stringify(node));",
    "const digest = await computeSha256HexWeb(payload);",
    "const verified = await verifyUiModuleAssetSha256(payload, digest);",
    "",
    "if (",
    "  !plugin.manifest.id ||",
    '  !SdkRoot.isApiVersionCompatible("1.2.0", "1.0.0") ||',
    '  !isApiVersionCompatible("1.2.0", "1.0.0") ||',
    '  resolveHostPlatform("darwin", "arm64") !== "darwin-arm64" ||',
    '  !isValidRpcNamespace("plugins.community.smoke.ping") ||',
    '  !computeProfileKey({ track: "stateless-api", prefixChannel: "request-prefix", turnAppend: "suffix-request", compaction: "host-boundary", usageVisibility: "full" }).includes("stateless-api") ||',
    "  UiRoot.FROZEN_PRIMITIVE_NAMES.length !== 12 ||",
    '  !isValidSandboxEnvelope({ type: "ready", nonce: "n1" }, "n1") ||',
    '  !buildPluginClientAssetUrl({ pluginId: "community.smoke", version: "0.1.0", assetPath: "panel.js" }).includes("community.smoke") ||',
    "  !verified.ok ||",
    "  _legacyTypeRef !== null",
    ") {",
    '  throw new Error("External consumer smoke assertions failed.");',
    "}",
    'console.log("EXTERNAL_CONSUMER_OK");',
    "",
  ].join("\n");

  NodeFS.writeFileSync(NodePath.join(consumerDir, "smoke.ts"), smokeTs, "utf8");

  const tsc = resolveTscCommand(input.repoRoot);
  runSyncOrThrow(tsc.command, [...tsc.argsPrefix, "-p", "tsconfig.json"], {
    cwd: consumerDir,
    env: withRepoBinPath(input.repoRoot),
    viaCmdOnWin: tsc.command.endsWith(".cmd"),
  });

  const smokeRun = runSyncOrThrow(process.execPath, ["smoke.ts"], { cwd: consumerDir });
  if (!smokeRun.includes("EXTERNAL_CONSUMER_OK")) {
    throw new Error(`External consumer runtime smoke did not succeed:\n${smokeRun}`);
  }
}

function verifyHelloExampleTemplate(input: {
  readonly repoRoot: string;
  readonly tarBin: string;
  readonly scratchRoot: string;
  readonly packages: ReadonlyArray<VerifiedPackageSummary>;
}): void {
  const sourceExample = NodePath.join(input.repoRoot, "examples", "plugins", "hello-cobyte");
  if (!NodeFS.existsSync(sourceExample)) {
    throw new Error(`Missing community example template at ${sourceExample}.`);
  }

  const exampleWorkDir = NodePath.join(input.scratchRoot, "hello-cobyte-example");
  NodeFS.cpSync(sourceExample, exampleWorkDir, { recursive: true });
  const nodeModulesDir = NodePath.join(exampleWorkDir, "node_modules");

  installPackedTarballsIntoNodeModules(
    input.tarBin,
    nodeModulesDir,
    input.packages,
    NodePath.join(input.scratchRoot, "example-extract"),
  );
  linkOrCopyEffect(input.repoRoot, nodeModulesDir);

  const typesNodeCandidates = [
    NodePath.join(input.repoRoot, "node_modules", "@types", "node"),
    NodePath.join(input.repoRoot, "apps", "server", "node_modules", "@types", "node"),
  ];
  const typesNodeSrc = typesNodeCandidates.find((candidate) => NodeFS.existsSync(candidate));
  if (typesNodeSrc) {
    const typesDir = NodePath.join(nodeModulesDir, "@types");
    NodeFS.mkdirSync(typesDir, { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(typesNodeSrc),
      NodePath.join(typesDir, "node"),
      "junction",
    );
  }

  const tsc = resolveTscCommand(input.repoRoot);
  runSyncOrThrow(tsc.command, [...tsc.argsPrefix, "-p", "tsconfig.json"], {
    cwd: exampleWorkDir,
    env: withRepoBinPath(input.repoRoot),
    viaCmdOnWin: tsc.command.endsWith(".cmd"),
  });

  runSyncOrThrow(process.execPath, ["--test", "tests/plugin.verify.ts"], {
    cwd: exampleWorkDir,
  });
}

function main(): void {
  const repoRoot = NodePath.resolve(import.meta.dirname, "..");
  const args = parseCliArgs(process.argv.slice(2));
  const tarBin = resolveTarBin();
  const npm = resolveNpmCommand();
  const vp = resolveVpCommand();
  const env = withRepoBinPath(repoRoot);

  if (!args.skipBuild) {
    console.log(
      "[verify-public-sdk-pack] Building @cobyte/plugin-sdk and @cobyte/plugin-ui-renderer...",
    );
    runSyncOrThrow(
      vp.command,
      ["run", "--filter", "@cobyte/plugin-sdk", "--filter", "@cobyte/plugin-ui-renderer", "build"],
      { cwd: repoRoot, env, viaCmdOnWin: vp.viaCmdOnWin },
    );
  }

  const scratchRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-public-sdk-pack-"));
  try {
    const verifiedSummaries: Array<VerifiedPackageSummary> = [];

    for (const target of TARGET_PACKAGES) {
      const pkgDir = NodePath.join(repoRoot, target.workspaceDir);
      const workspacePkg = JSON.parse(
        NodeFS.readFileSync(NodePath.join(pkgDir, "package.json"), "utf8"),
      ) as WorkspacePackageJson;

      const stageDir = NodePath.join(
        scratchRoot,
        "stage",
        target.expectedPublicName.replace("/", "__"),
      );
      NodeFS.mkdirSync(stageDir, { recursive: true });

      const publicManifest = buildPublicManifest(
        workspacePkg,
        target.expectedPublicName,
        args.versionOverride,
      );
      NodeFS.writeFileSync(
        NodePath.join(stageDir, "package.json"),
        `${JSON.stringify(publicManifest, null, 2)}\n`,
        "utf8",
      );

      for (const entry of ["dist", "README.md", "LICENSE"]) {
        const srcPath = NodePath.join(pkgDir, entry);
        if (!NodeFS.existsSync(srcPath)) {
          throw new Error(`Missing required publish asset "${entry}" in ${target.workspaceDir}.`);
        }
        NodeFS.cpSync(srcPath, NodePath.join(stageDir, entry), { recursive: true });
      }

      const dryRunStdout = runSyncOrThrow(npm.command, ["pack", "--dry-run", "--json"], {
        cwd: stageDir,
        env,
        viaCmdOnWin: npm.viaCmdOnWin,
      });
      const dryRunMeta = parseNpmPackJson(dryRunStdout);

      const tarballsDir = NodePath.join(scratchRoot, "tarballs");
      NodeFS.mkdirSync(tarballsDir, { recursive: true });
      const packStdout = runSyncOrThrow(
        npm.command,
        ["pack", "--json", "--pack-destination", tarballsDir],
        {
          cwd: stageDir,
          env,
          viaCmdOnWin: npm.viaCmdOnWin,
        },
      );
      const packMeta = parseNpmPackJson(packStdout);
      const tarballPath = NodePath.join(tarballsDir, packMeta.filename);

      if (dryRunMeta.entryCount !== packMeta.entryCount) {
        throw new Error(
          `Dry-run file count (${dryRunMeta.entryCount}) differed from real pack (${packMeta.entryCount}) for ${target.expectedPublicName}.`,
        );
      }

      const unpackDir = NodePath.join(
        scratchRoot,
        "unpacked",
        target.expectedPublicName.replace("/", "__"),
      );
      NodeFS.mkdirSync(unpackDir, { recursive: true });
      runSyncOrThrow(tarBin, ["-xzf", tarballPath, "-C", unpackDir], { cwd: unpackDir });

      auditUnpackedTarball({
        unpackedPackageDir: NodePath.join(unpackDir, "package"),
        expectedPublicName: target.expectedPublicName,
        forbidEffect: target.forbidEffect,
        expectedExports: workspacePkg.publishConfig?.exports ?? {},
      });

      const digest = sha256File(tarballPath);
      verifiedSummaries.push({
        workspaceDir: target.workspaceDir,
        publicName: packMeta.name,
        version: packMeta.version,
        tarballName: packMeta.filename,
        tarballPath,
        sizeBytes: packMeta.size,
        unpackedSizeBytes: packMeta.unpackedSize,
        entryCount: packMeta.entryCount,
        sha256: digest,
        files: packMeta.files.map((file) => file.path).toSorted(),
      });
    }

    console.log(
      "[verify-public-sdk-pack] Verifying external empty consumer TypeScript + Node ESM import...",
    );
    verifyExternalConsumerProject({
      repoRoot,
      tarBin,
      scratchRoot,
      packages: verifiedSummaries,
    });

    console.log(
      "[verify-public-sdk-pack] Verifying examples/plugins/hello-cobyte against packed tarballs...",
    );
    verifyHelloExampleTemplate({
      repoRoot,
      tarBin,
      scratchRoot,
      packages: verifiedSummaries,
    });

    if (args.outputDir) {
      const resolvedOut = NodePath.resolve(repoRoot, args.outputDir);
      NodeFS.mkdirSync(resolvedOut, { recursive: true });
      const exportedManifest: Array<Record<string, unknown>> = [];
      for (const summary of verifiedSummaries) {
        const destTarball = NodePath.join(resolvedOut, summary.tarballName);
        NodeFS.copyFileSync(summary.tarballPath, destTarball);
        exportedManifest.push({
          publicName: summary.publicName,
          version: summary.version,
          tarballName: summary.tarballName,
          sizeBytes: summary.sizeBytes,
          unpackedSizeBytes: summary.unpackedSizeBytes,
          entryCount: summary.entryCount,
          sha256: summary.sha256,
          files: summary.files,
        });
      }
      NodeFS.writeFileSync(
        NodePath.join(resolvedOut, "sdk-pack-manifest.json"),
        `${JSON.stringify({ packages: exportedManifest }, null, 2)}\n`,
        "utf8",
      );
      console.log(`[verify-public-sdk-pack] Exported verified tarballs to ${resolvedOut}`);
    }

    console.log("[verify-public-sdk-pack] PASS:");
    for (const summary of verifiedSummaries) {
      console.log(
        `  - ${summary.publicName}@${summary.version} -> ${summary.tarballName} ` +
          `(gzip=${summary.sizeBytes}B, unpacked=${summary.unpackedSizeBytes}B, files=${summary.entryCount}, sha256=${summary.sha256.slice(0, 16)}...)`,
      );
    }
  } finally {
    NodeFS.rmSync(scratchRoot, { recursive: true, force: true });
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main();
}
