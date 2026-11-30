import type { APIRoute } from "astro";

import { buildCoByteProjectFileJsonSchema } from "@cobyte/shared/cobyteProjectFile";

export const GET: APIRoute = () =>
  new Response(`${JSON.stringify(buildCoByteProjectFileJsonSchema(), null, 2)}\n`, {
    headers: { "Content-Type": "application/json" },
  });
