import { defineConfig, type Plugin } from "vite";
import { buildPagesHeaders, setHeaders } from "./headers.mjs";
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

function resolveApiOrigin(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return "";
  const parsed = new URL(trimmed);
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      "COBYTE_REMOTE_API_ORIGIN must be a bare HTTPS origin such as https://cobyte-relay.example.workers.dev",
    );
  }
  return parsed.origin;
}

const apiOrigin = resolveApiOrigin(process.env.COBYTE_REMOTE_API_ORIGIN);

const verifiedWorkerDigests = new Set<string>();
const verifiedChunkHashes = new Map<string, string>();

function guardBundle(isMainBuild = false): Plugin {
  let rootDir = "";
  return {
    name: "remote-runtime-budget",
    configResolved(config) {
      rootDir = config.root;
    },
    buildStart() {
      if (isMainBuild) {
        verifiedWorkerDigests.clear();
        verifiedChunkHashes.clear();
      }
    },
    generateBundle(_, outputs) {
      for (const output of Object.values(outputs)) {
        const relName = output.fileName.replaceAll("\\", "/");
        if (output.type === "chunk") {
          for (const id of Object.keys(output.modules)) {
            if (
              /(?:^|\/)node_modules\/(?:effect|@effect\/[^/]+)(?:\/|$)/u.test(
                id.replaceAll("\\", "/"),
              )
            ) {
              this.error("Effect runtime entered the remote bundle: " + id);
            }
          }
          const digest = NodeCrypto.createHash("sha256").update(output.code, "utf8").digest("hex");
          if (isMainBuild) {
            verifiedChunkHashes.set(relName, digest);
          } else {
            verifiedWorkerDigests.add(digest);
          }
          continue;
        }
        if (isMainBuild && relName.startsWith("assets/") && /\.(?:js|mjs)$/u.test(relName)) {
          const sourceBytes =
            typeof output.source === "string"
              ? Buffer.from(output.source, "utf8")
              : Buffer.from(output.source);
          const digest = NodeCrypto.createHash("sha256").update(sourceBytes).digest("hex");
          if (!verifiedWorkerDigests.has(digest)) {
            this.error("Unverified JS asset emitted without guardBundle module check: " + relName);
          }
          verifiedChunkHashes.set(relName, digest);
        }
      }
    },
    async closeBundle() {
      if (!isMainBuild || !rootDir) return;
      const cacheDir = NodePath.join(rootDir, "node_modules", ".cache");
      await NodeFSP.mkdir(cacheDir, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(cacheDir, "zero-effect-manifest.json"),
        JSON.stringify(
          {
            verifiedBy: "vite-guardBundle",
            chunks: Object.fromEntries(
              Array.from(verifiedChunkHashes.entries()).sort(([left], [right]) =>
                left.localeCompare(right),
              ),
            ),
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
    },
  };
}

const policy: Plugin = {
  name: "remote-csp",
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      setHeaders(new URL(req.url ?? "/", "http://localhost").pathname, res, apiOrigin);
      next();
    });
  },
  configurePreviewServer(server) {
    server.middlewares.use((req, res, next) => {
      setHeaders(new URL(req.url ?? "/", "http://localhost").pathname, res, apiOrigin);
      next();
    });
  },
};

function staticHostingHeaders(): Plugin {
  let outDir = "";
  return {
    name: "remote-static-headers",
    configResolved(config) {
      outDir = NodePath.resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      if (!apiOrigin || !outDir) return;
      await NodeFSP.writeFile(
        NodePath.join(outDir, "_headers"),
        buildPagesHeaders(apiOrigin),
        "utf8",
      );
    },
  };
}

export default defineConfig({
  base: "./",
  define: {
    __COBYTE_REMOTE_API_ORIGIN__: JSON.stringify(apiOrigin),
  },
  plugins: [
    guardBundle(true),
    policy,
    staticHostingHeaders(),
    {
      name: "remote-offline-shell",
      async generateBundle(_, bundle) {
        const assets = [
          "/index.html",
          "/icon.svg",
          "/manifest.webmanifest",
          "/module.html",
          "/module-frame.js",
          "/module-frame.css",
          ...Object.keys(bundle)
            .filter((name) => name.startsWith("assets/") && /\.(?:css|js)$/u.test(name))
            .sort()
            .map((name) => "/" + name),
        ];
        const index = JSON.stringify(assets);

        const worker = await NodeFSP.readFile(
          new URL("./offline-worker.js", import.meta.url),
          "utf8",
        );
        this.emitFile({
          type: "asset",
          fileName: "offline-worker.js",
          source: worker
            .replace(
              "RELEASE_HASH",
              JSON.stringify(NodeCrypto.createHash("sha256").update(index).digest("hex")),
            )
            .replace("RELEASE_FILES", JSON.stringify(assets.map((path) => path.slice(1)))),
        });
      },
    },
  ],
  worker: { format: "es", plugins: () => [guardBundle()] },
  build: { target: "es2022", sourcemap: false },
});
