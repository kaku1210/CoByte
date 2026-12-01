import { defineConfig, type Plugin } from "vite";
import { setHeaders } from "./headers.mjs";
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "node:crypto";

function guardBundle(): Plugin {
  return {
    name: "remote-runtime-budget",
    generateBundle(_, outputs) {
      for (const output of Object.values(outputs)) {
        if (output.type !== "chunk") continue;
        for (const id of Object.keys(output.modules)) {
          if (
            /(?:^|\/)node_modules\/(?:effect|@effect\/[^/]+)(?:\/|$)/u.test(
              id.replaceAll("\\", "/"),
            )
          ) {
            this.error("Effect runtime entered the remote bundle: " + id);
          }
        }
      }
    },
  };
}

const policy: Plugin = {
  name: "remote-csp",
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      setHeaders(new URL(req.url ?? "/", "http://localhost").pathname, res);
      next();
    });
  },
  configurePreviewServer(server) {
    server.middlewares.use((req, res, next) => {
      setHeaders(new URL(req.url ?? "/", "http://localhost").pathname, res);
      next();
    });
  },
};
export default defineConfig({
  base: "./",
  plugins: [
    guardBundle(),
    policy,
    {
      name: "remote-offline-shell",
      async generateBundle(_, bundle) {
        const assets = [
          "/index.html",
          "/icon.svg",
          "/manifest.webmanifest",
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
