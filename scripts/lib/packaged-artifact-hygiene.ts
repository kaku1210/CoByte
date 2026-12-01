// @effect-diagnostics nodeBuiltinImport:off - Build-time filesystem inspection uses Node fs/path directly for speed.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { getRawHeader, type DirectoryRecord } from "@electron/asar";
import { readOfficialCatalog } from "@cobyte/plugin-kernel";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const BUNDLED_DEFAULT_OFFICIAL_PLUGINS = [
  "builtin.legacy-importer",
  "official.scm-github",
  "official.scm-gitlab",
  "official.preview",
  "official.snapshot",
] as const;

export type BundledDefaultOfficialPluginId = (typeof BUNDLED_DEFAULT_OFFICIAL_PLUGINS)[number];

export type HygienePlatform = "mac" | "linux" | "win";
export type HygieneArch = "arm64" | "x64";
export type MachOArchitecture = "arm64" | "x64";

export const PackagedArtifactViolationKind = Schema.Literals([
  "forbidden-extension",
  "forbidden-package",
  "forbidden-content",
  "duplicate-playwright-core",
  "missing-bundled-plugin",
  "invalid-plugin-catalog",
  "macho-arch-mismatch",
]);
export type PackagedArtifactViolationKind = typeof PackagedArtifactViolationKind.Type;

export const PackagedArtifactViolation = Schema.Struct({
  kind: PackagedArtifactViolationKind,
  location: Schema.String,
  detail: Schema.String,
});
export type PackagedArtifactViolation = typeof PackagedArtifactViolation.Type;

export class PackagedArtifactHygieneError extends Schema.TaggedError<PackagedArtifactHygieneError>()(
  "PackagedArtifactHygieneError",
  {
    resourcesDir: Schema.String,
    violations: Schema.Array(PackagedArtifactViolation),
  },
) {
  override get message(): string {
    const preview = this.violations
      .slice(0, 12)
      .map((violation) => `[${violation.kind}] ${violation.location}: ${violation.detail}`)
      .join("\n");
    const suffix =
      this.violations.length > 12
        ? `\n... and ${String(this.violations.length - 12)} more violation(s).`
        : "";
    return `Packaged desktop artifact hygiene check failed for ${this.resourcesDir} (${String(this.violations.length)} violation(s)):\n${preview}${suffix}`;
  }
}

export interface CleanPackagedArtifactsSummary {
  readonly scannedAsars: ReadonlyArray<string>;
  readonly playwrightLocations: ReadonlyArray<string>;
  readonly bundledPluginsFound: ReadonlyArray<string>;
  readonly machOCheckedCount: number;
}

const FORBIDDEN_EXTENSIONS = [".patch", ".pdb", ".glb"] as const;
const CPU_TYPE_X86_64 = 0x01000007;
const CPU_TYPE_ARM64 = 0x0100000c;

function mapMachOCpuType(cpuType: number): MachOArchitecture | null {
  if (cpuType === CPU_TYPE_ARM64) return "arm64";
  if (cpuType === CPU_TYPE_X86_64) return "x64";
  return null;
}

/**
 * Inspects Mach-O 64-bit thin or universal (FAT) headers directly from bytes.
 * Returns `null` when `bytes` is not a Mach-O binary (including Java `.class` files).
 */
export function inspectMachOArchitectures(
  bytes: Uint8Array,
): ReadonlyArray<MachOArchitecture> | null {
  if (bytes.byteLength < 8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, false);

  // 64-bit thin Mach-O: 0xfeedfacf (big-endian) or 0xcffaedfe (little-endian).
  if (magic === 0xfeedfacf || magic === 0xcffaedfe) {
    const littleEndian = magic === 0xcffaedfe;
    const arch = mapMachOCpuType(view.getUint32(4, littleEndian));
    return arch ? [arch] : [];
  }

  // Universal (FAT) Mach-O: 0xcafebabe (big-endian) or 0xbebafeca (little-endian).
  // Guard `nfat_arch <= 16` so Java .class files (also 0xcafebabe) are not misclassified.
  if (magic === 0xcafebabe || magic === 0xbebafeca) {
    const littleEndian = magic === 0xbebafeca;
    const count = view.getUint32(4, littleEndian);
    if (count < 1 || count > 16 || bytes.byteLength < 8 + count * 20) {
      return null;
    }
    const arches = new Set<MachOArchitecture>();
    for (let index = 0; index < count; index += 1) {
      const cpuType = view.getUint32(8 + index * 20, littleEndian);
      const arch = mapMachOCpuType(cpuType);
      if (arch) arches.add(arch);
    }
    return [...arches].toSorted();
  }

  return null;
}

function normalizePosix(value: string): string {
  return value.replaceAll("\\", "/");
}

function collectArchivedAsarFiles(
  directory: DirectoryRecord,
  parentPath = "",
  output: string[] = [],
): readonly string[] {
  for (const [name, entry] of Object.entries(directory.files)) {
    const entryPath = parentPath.length === 0 ? name : `${parentPath}/${name}`;
    if ("files" in entry) {
      collectArchivedAsarFiles(entry, entryPath, output);
    } else if (!entry.unpacked) {
      // Skip unpacked entries here; disk scan covers `*.asar.unpacked` without double-counting.
      output.push(entryPath);
    }
  }
  return output;
}

async function listFilesRecursively(rootDir: string): Promise<string[]> {
  const results: string[] = [];
  if (!NodeFS.existsSync(rootDir)) return results;

  const stack: Array<{ readonly dir: string; readonly relPrefix: string }> = [
    { dir: rootDir, relPrefix: "" },
  ];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    const entries = await NodeFSP.readdir(current.dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = NodePath.join(current.dir, entry.name);
      const relPath = current.relPrefix ? `${current.relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push({ dir: fullPath, relPrefix: relPath });
      } else if (entry.isFile()) {
        results.push(relPath);
      }
    }
  }

  return results;
}

async function readFilePrefix(filePath: string, maxBytes: number): Promise<Uint8Array> {
  const handle = await NodeFSP.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Removes build-time-only files (`patches/`, `.pdb`, `.glb`, `.map`, unused node-pty conpty
 * sources/prebuilds) from a staged desktop or server directory AFTER `vp install --prod`
 * and BEFORE ASAR packaging.
 */
export const pruneStagedArtifactBloat = Effect.fn("desktopArtifact.pruneStagedArtifactBloat")(
  function* (input: {
    readonly stageDir: string;
    readonly platform: HygienePlatform;
    readonly arch: HygieneArch;
  }) {
    return yield* Effect.promise(async () => {
      let removedCount = 0;
      const removePath = async (targetPath: string) => {
        try {
          await NodeFSP.lstat(targetPath);
        } catch {
          return;
        }
        await NodeFSP.rm(targetPath, { recursive: true, force: true });
        removedCount += 1;
      };

      // 1. Patches are only consumed during staged `pnpm install` and must never ship in ASARs.
      await removePath(NodePath.join(input.stageDir, "patches"));

      const nodeModulesDir = NodePath.join(input.stageDir, "node_modules");
      if (!NodeFS.existsSync(nodeModulesDir)) {
        return { removedCount };
      }

      // 2. Prune build-time ConPTY source copies and duplicate prebuilds inside every node-pty copy.
      const stack = [nodeModulesDir];
      const visitedReal = new Set<string>();
      while (stack.length > 0) {
        const currentDir = stack.pop();
        if (!currentDir) break;
        let realDir: string;
        try {
          realDir = await NodeFSP.realpath(currentDir);
        } catch {
          continue;
        }
        if (visitedReal.has(realDir)) continue;
        visitedReal.add(realDir);

        let entries: NodeFS.Dirent[];
        try {
          entries = await NodeFSP.readdir(currentDir, { withFileTypes: true });
        } catch {
          continue;
        }

        const dirBase = NodePath.basename(currentDir);
        if (dirBase === "node-pty") {
          await removePath(NodePath.join(currentDir, "third_party", "conpty"));
          await removePath(NodePath.join(currentDir, "build", "Release", "obj"));
          const buildReleaseDir = NodePath.join(currentDir, "build", "Release");
          const hasBuiltWindowsAddon = NodeFS.existsSync(
            NodePath.join(buildReleaseDir, "conpty.node"),
          );
          if (input.platform === "win") {
            if (hasBuiltWindowsAddon) {
              // node-pty/lib/utils.js loads build/Release before prebuilds; drop redundant prebuilds.
              await removePath(NodePath.join(currentDir, "prebuilds"));
            } else {
              const prebuildsDir = NodePath.join(currentDir, "prebuilds");
              const keepPrebuild = `win32-${input.arch}`;
              if (NodeFS.existsSync(prebuildsDir)) {
                for (const prebuild of await NodeFSP.readdir(prebuildsDir)) {
                  if (prebuild !== keepPrebuild) {
                    await removePath(NodePath.join(prebuildsDir, prebuild));
                  }
                }
                if (NodeFS.existsSync(NodePath.join(prebuildsDir, keepPrebuild, "conpty.node"))) {
                  // Prebuilt conpty.node loads conpty/OpenConsole.exe beside itself; drop orphan build/Release copy.
                  await removePath(buildReleaseDir);
                }
              }
            }
          } else if (input.platform === "mac") {
            const prebuildsDir = NodePath.join(currentDir, "prebuilds");
            if (NodeFS.existsSync(prebuildsDir)) {
              const keepPrebuild = `darwin-${input.arch}`;
              for (const prebuild of await NodeFSP.readdir(prebuildsDir)) {
                if (prebuild !== keepPrebuild) {
                  await removePath(NodePath.join(prebuildsDir, prebuild));
                }
              }
            }
          }
        }

        // Refresh after directory-level pruning.
        try {
          entries = await NodeFSP.readdir(currentDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          const entryPath = NodePath.join(currentDir, entry.name);
          // Prune unused commercial @statsig/* trees and symlinks (e.g. leftover @cursor/sdk pkg dep).
          if (
            (dirBase === "node_modules" && entry.name === "@statsig") ||
            (dirBase === ".pnpm" && entry.name.startsWith("@statsig+"))
          ) {
            await removePath(entryPath);
            continue;
          }
          if (entry.isSymbolicLink()) continue;
          if (entry.isDirectory()) {
            stack.push(entryPath);
            continue;
          }
          if (!entry.isFile()) continue;
          const lower = entry.name.toLowerCase();
          if (
            lower.endsWith(".pdb") ||
            lower.endsWith(".glb") ||
            lower.endsWith(".patch") ||
            lower.endsWith(".map") ||
            lower.endsWith(".ipdb") ||
            lower.endsWith(".iobj") ||
            (currentDir.endsWith(`${NodePath.sep}build${NodePath.sep}Release`) &&
              (lower.endsWith(".lib") || lower.endsWith(".exp")))
          ) {
            await removePath(entryPath);
          }
        }
      }

      return { removedCount };
    });
  },
);

function checkPathViolations(
  locationPrefix: string,
  posixPath: string,
  platform: HygienePlatform,
  arch: HygieneArch,
  violations: PackagedArtifactViolation[],
): void {
  const lower = posixPath.toLowerCase();
  const fullLocation = `${locationPrefix}:${posixPath}`;

  for (const ext of FORBIDDEN_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      violations.push({
        kind: "forbidden-extension",
        location: fullLocation,
        detail: `Forbidden ${ext} artifact must not ship inside packaged desktop output.`,
      });
    }
  }

  if (
    /(?:^|\/)(?:node_modules\/(?:@(?:clerk|statsig|betteroffice|transcribe-cpp)\/|@cursor\/sdk(?:[-/]|$)|(?:transcribe-cpp|pdfjs-dist)\/)|\.pnpm\/@(?:clerk|statsig|cursor\+sdk|transcribe-cpp|betteroffice)\+)/i.test(
      posixPath,
    ) ||
    /(?:^|\/)(?:ggml(?:-[\w-]+)?\.dll|(?:docx_(?:edit|layout|parse)|ooxml_opc|xlsx_wasm|pptx_wasm)_bg(?:-[\w-]+)?\.wasm|Noto(?:Sans(?:JP|KR|SC|TC)|SerifSC)-Regular(?:-[\w-]+)?\.otf|pdfjs\/(?:jbig2|openjpeg|qcms_bg|quickjs-eval)\.wasm)$/i.test(
      posixPath,
    )
  ) {
    violations.push({
      kind: "forbidden-package",
      location: fullLocation,
      detail: "Commercial SDK or on-demand dependency found in core package.",
    });
  }

  if (platform === "mac") {
    const unusedArch = arch === "arm64" ? "x64" : "arm64";
    if (lower.includes(`/prebuilds/darwin-${unusedArch}/`)) {
      violations.push({
        kind: "macho-arch-mismatch",
        location: fullLocation,
        detail: `darwin-${arch} package must not carry darwin-${unusedArch} native prebuilds.`,
      });
    }
  }
}

/** ASAR stores file bodies uncompressed. Scan the entire byte stream, including headers,
 * loose native files and notices, keeping overlap for signatures spanning two reads. */
async function inspectContent(
  filePath: string,
  location: string,
  platform: HygienePlatform,
  violations: PackagedArtifactViolation[],
) {
  // macOS passkey validation uses the public suffix list, and the bundled legacy importer's
  // denylist intentionally excludes legacy "clerk" folders from migration.
  const allowBareClerkLiteral =
    platform === "mac" ||
    location === "resources:bundled-plugins/builtin.legacy-importer/dist/importer.cjs";
  const brandedContent = allowBareClerkLiteral
    ? /statsig|s\0t\0a\0t\0s\0i\0g|@clerk[+\/]|clerk\.accounts\.dev|clerk(?:Session|LoadFailure)/i
    : /statsig|clerk|s\0t\0a\0t\0s\0i\0g|c\0l\0e\0r\0k/i;
  let tail = "";
  for await (const chunk of NodeFS.createReadStream(filePath)) {
    const bytes = tail + (chunk as Buffer).toString("latin1");
    const match = brandedContent.exec(bytes);
    if (match) {
      violations.push({
        kind: "forbidden-content",
        location,
        detail: `Found commercial SDK signature "${match[0].replaceAll("\0", "")}".`,
      });
      return;
    }
    tail = bytes.slice(-20);
  }
}

/**
 * Verifies that packaged desktop ASAR archives, `.unpacked` native payloads, and `resources/`
 * contain zero `.patch`/`.pdb`/`.glb`/`@clerk/*` bloat, zero duplicate `playwright-core`
 * trees across ASARs, all 4 default-bundled official plugin manifests, and strict single-arch
 * Mach-O hygiene on macOS (`arm64` vs `x64`).
 */
export const assertCleanPackagedArtifacts = Effect.fn(
  "desktopArtifact.assertCleanPackagedArtifacts",
)(function* (input: {
  readonly resourcesDir: string;
  readonly platform: HygienePlatform;
  readonly arch: HygieneArch;
  readonly expectBundledPlugins?: boolean;
  readonly allowLocalTestCatalog?: boolean;
  readonly trustedCatalogPublicKeys?: Readonly<Record<string, string>>;
}) {
  const result = yield* Effect.promise(async () => {
    const violations: PackagedArtifactViolation[] = [];
    const scannedAsars: string[] = [];
    const playwrightLocations = new Set<string>();
    const bundledPluginsFound: string[] = [];
    let machOCheckedCount = 0;

    // 1. Inspect top-level ASARs under resourcesDir (`app.asar`, `server.asar`, etc.).
    const topEntries = NodeFS.existsSync(input.resourcesDir)
      ? await NodeFSP.readdir(input.resourcesDir, { withFileTypes: true })
      : [];
    const asarNames = topEntries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".asar"))
      .map((entry) => entry.name)
      .toSorted();

    for (const asarName of asarNames) {
      const asarPath = NodePath.join(input.resourcesDir, asarName);
      scannedAsars.push(asarName);
      const rawHeader = getRawHeader(asarPath);
      const archivedFiles = collectArchivedAsarFiles(rawHeader.header);
      for (const file of archivedFiles) {
        const posixPath = normalizePosix(file);
        checkPathViolations(asarName, posixPath, input.platform, input.arch, violations);
        if (
          /(?:^|\/)node_modules\/playwright-core\/package\.json$/i.test(posixPath) ||
          /(?:^|\/)node_modules\/playwright-core\/index\.js$/i.test(posixPath)
        ) {
          playwrightLocations.add(asarName);
        }
      }
    }

    // 2. Walk loose files under resourcesDir (including `*.asar.unpacked`, `bundled-plugins`, etc.).
    const looseFiles = await listFilesRecursively(input.resourcesDir);
    for (const relPath of looseFiles) {
      const posixPath = normalizePosix(relPath);
      await inspectContent(
        NodePath.join(input.resourcesDir, relPath),
        `resources:${posixPath}`,
        input.platform,
        violations,
      );
      if (posixPath.endsWith(".asar")) continue;
      checkPathViolations("resources", posixPath, input.platform, input.arch, violations);

      if (
        /(?:^|\/)node_modules\/playwright-core\/package\.json$/i.test(posixPath) &&
        !posixPath.startsWith("app.asar.unpacked/") &&
        !posixPath.startsWith("server.asar.unpacked/")
      ) {
        playwrightLocations.add("resources");
      }

      if (input.platform === "mac") {
        const lower = posixPath.toLowerCase();
        const isMachOCandidate =
          lower.endsWith(".node") ||
          lower.endsWith(".dylib") ||
          lower.endsWith(".so") ||
          lower.startsWith("resource-monitor/") ||
          lower.startsWith("apple-speech/");
        if (isMachOCandidate) {
          const fullPath = NodePath.join(input.resourcesDir, relPath);
          const prefix = await readFilePrefix(fullPath, 512);
          const arches = inspectMachOArchitectures(prefix);
          if (arches !== null) {
            machOCheckedCount += 1;
            if (!arches.includes(input.arch)) {
              violations.push({
                kind: "macho-arch-mismatch",
                location: `resources:${posixPath}`,
                detail: `Expected Mach-O slice for darwin-${input.arch}, found [${arches.join(", ") || "unknown"}].`,
              });
            }
          }
        }
      }
    }

    // 3. Enforce single deduplicated playwright-core across all ASARs / resources.
    if (playwrightLocations.size > 1) {
      violations.push({
        kind: "duplicate-playwright-core",
        location: [...playwrightLocations].toSorted().join(", "),
        detail: `Found duplicate playwright-core installations across multiple archives (${[...playwrightLocations].toSorted().join(", ")}).`,
      });
    }

    // 4. Verify the 4 default-bundled official plugin manifests are staged in resources/bundled-plugins/.
    if (input.expectBundledPlugins !== false) {
      for (const pluginId of BUNDLED_DEFAULT_OFFICIAL_PLUGINS) {
        const manifestPath = NodePath.join(
          input.resourcesDir,
          "bundled-plugins",
          pluginId,
          "cobyte-plugin.json",
        );
        if (NodeFS.existsSync(manifestPath)) {
          bundledPluginsFound.push(pluginId);
        } else {
          violations.push({
            kind: "missing-bundled-plugin",
            location: `resources/bundled-plugins/${pluginId}/cobyte-plugin.json`,
            detail: `Default-bundled official plugin manifest is missing for '${pluginId}'.`,
          });
        }
      }
    }

    return {
      violations,
      summary: {
        scannedAsars,
        playwrightLocations: [...playwrightLocations].toSorted(),
        bundledPluginsFound,
        machOCheckedCount,
      } satisfies CleanPackagedArtifactsSummary,
    };
  });

  if (input.expectBundledPlugins !== false) {
    yield* readOfficialCatalog(NodePath.join(input.resourcesDir, "bundled-plugins"), {
      allowLocalTestKey: input.allowLocalTestCatalog === true,
      ...(input.trustedCatalogPublicKeys
        ? { trustedPublicKeys: input.trustedCatalogPublicKeys }
        : {}),
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          result.violations.push({
            kind: "invalid-plugin-catalog",
            location: "resources/bundled-plugins/registry.json",
            detail: error.message,
          });
        }),
      ),
    );
  }

  if (result.violations.length > 0) {
    return yield* new PackagedArtifactHygieneError({
      resourcesDir: input.resourcesDir,
      violations: result.violations,
    });
  }

  return result.summary;
});
