export const framePolicy =
  "default-src 'none'; script-src 'self' blob:; style-src 'self'; connect-src 'none'; img-src blob:; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts";

/** @param {string} [apiOrigin] */
export function buildDocumentPolicy(apiOrigin = "") {
  const connectSrc = apiOrigin ? `'self' ${apiOrigin}` : "'self'";
  return `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self'; frame-ancestors 'none'; connect-src ${connectSrc}; img-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'`;
}

export const documentPolicy = buildDocumentPolicy();

/** @param {string} [apiOrigin] */
export function buildPagesHeaders(apiOrigin = "") {
  const appCsp = buildDocumentPolicy(apiOrigin);
  return [
    "/*",
    `  Content-Security-Policy: ${appCsp}`,
    "  Referrer-Policy: no-referrer",
    "  X-Content-Type-Options: nosniff",
    "  Cache-Control: no-store",
    "",
    "/module",
    "  ! Content-Security-Policy",
    `  Content-Security-Policy: ${framePolicy}`,
    "",
    "/module.html",
    "  ! Content-Security-Policy",
    `  Content-Security-Policy: ${framePolicy}`,
    "",
    "/remote/module",
    "  ! Content-Security-Policy",
    `  Content-Security-Policy: ${framePolicy}`,
    "",
    "/remote/module.html",
    "  ! Content-Security-Policy",
    `  Content-Security-Policy: ${framePolicy}`,
    "",
  ].join("\n");
}

/** @param {string} path @param {import("node:http").ServerResponse} response @param {string} [apiOrigin] */
export function setHeaders(path, response, apiOrigin = "") {
  const isFrame =
    path === "/module" ||
    path === "/module.html" ||
    path === "/remote/module" ||
    path === "/remote/module.html";
  response.setHeader(
    "Content-Security-Policy",
    isFrame ? framePolicy : buildDocumentPolicy(apiOrigin),
  );
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "no-store");
}
