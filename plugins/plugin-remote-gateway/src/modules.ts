// @effect-diagnostics nodeBuiltinImport:off -- Host gateway serves verified on-demand Web ESM modules from packages/ui-modules.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  computeSha256HexWeb,
  type UiModuleManifest,
} from "@cobyte/plugin-ui-renderer/moduleProtocol";
import type { RemoteUiModuleDescriptor, RemoteUiModuleId } from "@cobyte/surface-bridge";
import { signModule, type RemoteCryptoKey, type SignedModule } from "@cobyte/surface-bridge/remote";

interface ModuleCatalogEntry {
  readonly id: RemoteUiModuleId;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly entryPath: string;
  readonly dir: string;
}

const CATALOG: ReadonlyArray<ModuleCatalogEntry> = [
  {
    id: "ui.diff-viewer",
    name: "Code Diff Viewer",
    description: "Inspect unified file diffs, hunks, and quote changes into chat.",
    version: "0.1.0",
    entryPath: "diff-viewer.mjs",
    dir: "diff-viewer",
  },
  {
    id: "ui.quick-commands",
    name: "Quick Commands Palette",
    description: "Searchable prompt templates and slash commands with variable fill.",
    version: "0.1.0",
    entryPath: "quick-commands.mjs",
    dir: "quick-commands",
  },
  {
    id: "ui.media-viewer",
    name: "Encrypted Media Viewer",
    description: "360px encrypted WebP thumbnails and on-demand full-resolution AEAD viewer.",
    version: "0.1.0",
    entryPath: "media-viewer.mjs",
    dir: "media-viewer",
  },
  {
    id: "ui.terminal-lite",
    name: "Read-Only Log Stream",
    description: "Bounded ring-buffer log viewer for thread command outputs (read-only).",
    version: "0.1.0",
    entryPath: "terminal-lite.mjs",
    dir: "terminal-lite",
  },
  {
    id: "ui.doc-pdf",
    name: "PDF Document Viewer",
    description:
      "On-demand offline PDF inspector with FlateDecode text layer, search, and quoting.",
    version: "0.1.0",
    entryPath: "doc-pdf.mjs",
    dir: "doc-pdf",
  },
  {
    id: "ui.doc-office",
    name: "Office Document Viewer",
    description: "On-demand DOCX, XLSX, PPTX, and CSV viewer running fully inside the sandbox.",
    version: "0.1.0",
    entryPath: "doc-office.mjs",
    dir: "doc-office",
  },
  {
    id: "ui.math-mermaid",
    name: "Math & Mermaid Renderer",
    description:
      "On-demand KaTeX/MathML equations and Mermaid flowchart, sequence, state, and pie SVGs.",
    version: "0.1.0",
    entryPath: "math-mermaid.mjs",
    dir: "math-mermaid",
  },
  {
    id: "ui.decision-deck",
    name: "Decision Card Stack",
    description:
      "One-handed approval and question card deck enforcing SEC-04 desktop high-risk gates.",
    version: "0.1.0",
    entryPath: "decision-deck.mjs",
    dir: "decision-deck",
  },
];

const ALIASES: Readonly<Record<string, RemoteUiModuleId>> = {
  "builtin.remote-gateway": "ui.quick-commands",
};

interface LoadedModule {
  readonly entry: ModuleCatalogEntry;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

const loadedCache = new Map<RemoteUiModuleId, Promise<LoadedModule>>();

async function resolveModuleSource(dir: string): Promise<Uint8Array> {
  const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  const envDir = process.env.COBYTE_UI_MODULES_DIR?.trim();
  const candidates = [
    ...(envDir ? [NodePath.resolve(envDir, dir, "index.mjs")] : []),
    // Packaged server distribution layouts (apps/server/dist/ui-modules and SEA sibling directory)
    NodePath.resolve(here, "ui-modules", dir, "index.mjs"),
    NodePath.resolve(here, "../ui-modules", dir, "index.mjs"),
    NodePath.resolve(NodePath.dirname(process.execPath), "ui-modules", dir, "index.mjs"),
    // Source-tree monorepo checkout layouts
    NodePath.resolve(here, "../../../packages/ui-modules", dir, "index.mjs"),
    NodePath.resolve(here, "../../packages/ui-modules", dir, "index.mjs"),
  ];
  for (const candidate of candidates) {
    try {
      const buf = await NodeFSP.readFile(candidate);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch {
      // Try next candidate directory.
    }
  }
  throw new Error(`UI module source missing for ${dir}`);
}

async function loadEntry(entry: ModuleCatalogEntry): Promise<LoadedModule> {
  const bytes = await resolveModuleSource(entry.dir);
  const sha256 = await computeSha256HexWeb(bytes);
  return { entry, bytes, sha256 };
}

function getLoaded(id: RemoteUiModuleId): Promise<LoadedModule> {
  const existing = loadedCache.get(id);
  if (existing) return existing;
  const entry = CATALOG.find((item) => item.id === id);
  if (!entry) return Promise.reject(new Error(`Unknown UI module: ${id}`));
  const pending = loadEntry(entry).catch((error) => {
    loadedCache.delete(id);
    throw error;
  });
  loadedCache.set(id, pending);
  return pending;
}

/** Resolve a requested moduleId or legacy pluginId into a known first-batch UI module ID. */
export function resolveRemoteModuleId(rawId: string): RemoteUiModuleId | null {
  const normalized = ALIASES[rawId] ?? rawId;
  return CATALOG.some((item) => item.id === normalized) ? (normalized as RemoteUiModuleId) : null;
}

/** List all first-batch on-demand UI modules with verified SHA-256 metadata. */
export async function listRemoteUiModules(): Promise<RemoteUiModuleDescriptor[]> {
  const loaded = await Promise.all(CATALOG.map((item) => getLoaded(item.id)));
  return loaded.map(({ entry, bytes, sha256 }) => ({
    id: entry.id,
    name: entry.name,
    description: entry.description,
    version: entry.version,
    entryPath: entry.entryPath,
    sizeBytes: bytes.byteLength,
    sha256,
  }));
}

/** Build and Ed25519-sign an on-demand UI module bundle with its SHA-256 digest. */
export async function loadSignedRemoteUiModule(
  rawId: string,
  signingPrivateKey: RemoteCryptoKey,
): Promise<SignedModule | null> {
  const resolved = resolveRemoteModuleId(rawId);
  if (!resolved) return null;
  const { entry, bytes, sha256 } = await getLoaded(resolved);
  const manifest: UiModuleManifest = {
    pluginId: entry.id,
    version: entry.version,
    entryPath: entry.entryPath,
    trust: "builtin",
    surfaces: ["desktop-web", "mobile-pwa"],
    assets: [{ path: entry.entryPath, kind: "esm", sha256 }],
  };
  return signModule(signingPrivateKey, manifest, bytes);
}
