// Exercise the standalone, distributable archives with a real browser and local file grants.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const repo = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const webRequire = NodeModule.createRequire(new URL("../apps/web/package.json", import.meta.url));
const { chromium } = webRequire("playwright");
const JSZip = webRequire("jszip");
const archives = NodePath.resolve(process.argv[2] ?? NodePath.join(repo, "release/plugins"));
const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-docs-"));
const files = new Map();
const mime = {
  ".mjs": "text/javascript",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".otf": "font/otf",
  ".ttf": "font/ttf",
};
const pdf = [
  "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
  "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
  "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj",
  "4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
  "5 0 obj << /Length 39 >> stream\nBT /F1 20 Tf 20 700 Td (Document) Tj ET\nendstream endobj",
];
const pdfBody = "%PDF-1.4\n" + pdf.join("\n") + "\n";
const offsets = pdf.map((o) => String(pdfBody.indexOf(o)).padStart(10, "0") + " 00000 n ");
const server = NodeHttp.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(
      '<style>body,#view,#view div{min-height:0}#view{height:650px}canvas{display:block}</style><main id="view"></main>',
    );
    return;
  }
  const file = files.get(url.pathname);
  if (!file) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "Content-Type": file.type, "X-Content-Type-Options": "nosniff" });
  res.end(file.bytes);
});
let browser;
try {
  files.set("/sample.pdf", {
    type: "application/pdf",
    bytes: Buffer.from(
      pdfBody +
        "xref\n0 6\n0000000000 65535 f \n" +
        offsets.join("\n") +
        "\ntrailer << /Size 6 /Root 1 0 R >>\nstartxref\n" +
        pdfBody.length +
        "\n%%EOF",
    ),
  });
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.file(
    "_rels/.rels",
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.file(
    "word/document.xml",
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Document 文档</w:t></w:r></w:p><w:sectPr/></w:body></w:document>',
  );
  files.set("/sample.docx", {
    type: "application/octet-stream",
    bytes: await zip.generateAsync({ type: "nodebuffer" }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch({ headless: true });
  for (const [id, kind] of [
    ["official.doc-pdf", "pdf"],
    ["official.doc-office", "docx"],
  ]) {
    const stage = NodePath.join(temp, id);
    await NodeFSP.mkdir(stage);
    NodeChildProcess.execFileSync("tar", [
      "-xzf",
      NodePath.join(archives, id + "-1.0.0-noarch.tgz"),
      "-C",
      stage,
    ]);
    const manifest = JSON.parse(
      await NodeFSP.readFile(NodePath.join(stage, "cobyte-plugin.json"), "utf8"),
    );
    NodeAssert.equal(manifest.id, id);
    const base = "/api/plugins/" + id + "/" + manifest.version + "/client/";
    for (const asset of manifest.clientAssets) {
      const bytes = await NodeFSP.readFile(NodePath.join(stage, "client", asset.path));
      NodeAssert.equal(
        NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
        asset.sha256,
        asset.path,
      );
      files.set(base + asset.path, {
        bytes,
        type: mime[NodePath.extname(asset.path)] ?? "application/octet-stream",
      });
    }
    const page = await browser.newPage();
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    page.on("pageerror", console.error);
    page.on("response", (r) => {
      if (!r.ok()) console.error(r.status(), r.url());
    });
    await page.goto(origin);
    try {
      await page.evaluate(
        async ({ base, id, kind }) => {
          const blob = await (await fetch(base + "index.mjs")).blob();
          const module = await import(URL.createObjectURL(blob));
          module.mount(document.querySelector("#view"), {
            pluginId: id,
            version: "1.0.0",
            host: { surface: "desktop-web", locale: "en", theme: "light", apiVersion: "1.0.0" },
            resolveAssetUrl: (asset) => new URL(base + asset, location.href).href,
            invokeRpc: async (method) =>
              method === "document.open"
                ? {
                    file: {
                      kind,
                      src: "/sample." + kind,
                      name: "Document",
                      positionKey: "sample",
                      initialView: { page: 0, offset: 0, zoom: null, left: 0 },
                    },
                  }
                : undefined,
          });
        },
        { base, id, kind },
      );
      await page.waitForFunction(
        () => document.querySelector("canvas") && document.body.textContent.includes("Document"),
        {},
        { timeout: 60_000 },
      );
      console.log(id + ": rendered " + kind + " through installed assets");
    } catch (cause) {
      throw new Error(id + ": " + (await page.locator("body").innerText()), { cause });
    } finally {
      await page.close();
    }
  }
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
  await NodeFSP.rm(temp, { recursive: true, force: true });
}
