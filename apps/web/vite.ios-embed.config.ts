// @effect-diagnostics nodeBuiltinImport:off -- Vite build config runs outside Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite-plus";

const MAX_WEBCORE_BUNDLE_BYTES = 1_572_864;
const FORBIDDEN_HEAVY_PACKAGES = ["@betteroffice", "pdfjs-dist", "sql.js"] as const;

function sha256Hex(content: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(content).digest("hex");
}

function escapeInlineScript(js: string): string {
  return js.replace(/<\/script/giu, "<\\/script");
}

/**
 * Produces a single self-contained `ios-embed.html` with inlined CSS + IIFE JS so iOS WKWebView
 * loads offline over `file://` or `Bundle.module` without CORS errors or SwiftPM path flattening issues.
 */
function iosWebCoreSingleFilePlugin(): Plugin {
  return {
    name: "cobyte:ios-webcore-single-file",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      let htmlFileName: string | null = null;
      let htmlSource = "";
      let jsFileName: string | null = null;
      let jsCode = "";
      const cssFileNames: string[] = [];
      const cssParts: string[] = [];

      for (const [fileName, item] of Object.entries(bundle)) {
        if (item.type === "chunk") {
          for (const moduleId of Object.keys(item.modules)) {
            for (const forbidden of FORBIDDEN_HEAVY_PACKAGES) {
              if (moduleId.includes(forbidden)) {
                this.error(
                  `[ios-webcore] Forbidden heavy package "${forbidden}" pulled into iOS bundle via ${moduleId}.`,
                );
              }
            }
          }
          if (item.isEntry) {
            jsFileName = fileName;
            jsCode = item.code;
          }
        } else if (item.type === "asset") {
          if (fileName.endsWith(".html")) {
            htmlFileName = fileName;
            htmlSource = typeof item.source === "string" ? item.source : item.source.toString();
          } else if (fileName.endsWith(".css")) {
            cssFileNames.push(fileName);
            cssParts.push(typeof item.source === "string" ? item.source : item.source.toString());
          }
        }
      }

      if (!htmlFileName || !jsFileName) {
        this.error("[ios-webcore] Expected ios-embed.html and entry JS chunk in build output.");
        return;
      }

      const combinedCss = cssParts.join("\n");
      let inlinedHtml = htmlSource
        .replace(/<link\b[^>]*rel="stylesheet"[^>]*>/giu, "")
        .replace(/<script\b[^>]*src="[^"]*"[^>]*>\s*<\/script>/giu, "");

      if (combinedCss.length > 0) {
        inlinedHtml = inlinedHtml.replace("</head>", () => `<style>${combinedCss}</style></head>`);
      }

      inlinedHtml = inlinedHtml.replace(
        "</body>",
        () => `<script>${escapeInlineScript(jsCode)}</script></body>`,
      );

      for (const cssName of cssFileNames) {
        delete bundle[cssName];
      }
      delete bundle[jsFileName];

      const htmlBytes = Buffer.byteLength(inlinedHtml, "utf8");
      if (htmlBytes >= MAX_WEBCORE_BUNDLE_BYTES) {
        this.error(
          `[ios-webcore] Bundle size ${htmlBytes} bytes exceeds 1.5 MiB budget (${MAX_WEBCORE_BUNDLE_BYTES} bytes).`,
        );
      }

      const htmlEntry = bundle[htmlFileName];
      if (htmlEntry && htmlEntry.type === "asset") {
        htmlEntry.source = inlinedHtml;
      }

      const manifest = {
        schemaVersion: 1,
        entry: "ios-embed.html",
        format: "self-contained-html",
        totalSizeBytes: htmlBytes,
        maxSizeBytes: MAX_WEBCORE_BUNDLE_BYTES,
        forbiddenPackagesExcluded: [...FORBIDDEN_HEAVY_PACKAGES],
        files: [
          {
            path: "ios-embed.html",
            sizeBytes: htmlBytes,
            sha256: sha256Hex(inlinedHtml),
          },
        ],
      };

      this.emitFile({
        type: "asset",
        fileName: "manifest.json",
        source: `${JSON.stringify(manifest, null, 2)}\n`,
      });
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  base: "./",
  publicDir: false,
  plugins: [react({ compiler: true }), tailwindcss(), iosWebCoreSingleFilePlugin()],
  resolve: {
    dedupe: ["react", "react-dom"],
  },
  build: {
    outDir: NodePath.resolve(
      import.meta.dirname,
      "../../ios/Sources/CoBytePluginUI/Resources/WebCore",
    ),
    emptyOutDir: true,
    cssCodeSplit: false,
    sourcemap: false,
    assetsInlineLimit: 100_000,
    rollupOptions: {
      input: NodePath.resolve(import.meta.dirname, "ios-embed.html"),
      output: {
        format: "iife",
        entryFileNames: "assets/ios-embed.js",
        assetFileNames: "assets/ios-embed.[ext]",
      },
    },
  },
});
