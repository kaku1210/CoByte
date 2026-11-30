export const documentPolicy =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self'; frame-ancestors 'none'; connect-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'";
export const framePolicy =
  "default-src 'none'; script-src 'self' blob:; connect-src 'none'; img-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts";
/** @param {string} path @param {import("node:http").ServerResponse} response */
export function setHeaders(path, response) {
  response.setHeader(
    "Content-Security-Policy",
    path === "/module.html" || path === "/remote/module.html" ? framePolicy : documentPolicy,
  );
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "no-store");
}
