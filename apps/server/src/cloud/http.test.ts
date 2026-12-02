import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentHttpApi } from "@cobyte/contracts";
import { expect, it } from "@effect/vitest";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ConnectHttp from "./http.ts";

class RetiredConnectApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.connect,
) {}

it("returns Gone for legacy machine requests without issuing credentials", async () => {
  const routes = HttpApiBuilder.layer(RetiredConnectApi).pipe(
    Layer.provide(ConnectHttp.layer),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
    Layer.provide(Layer.mock(EnvironmentAuth.EnvironmentAuth)({})),
    Layer.provideMerge(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
    Layer.provideMerge(NodeServices.layer),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  try {
    for (const operation of ["mint-credential", "health"]) {
      const response = await handler(
        new Request(`http://localhost/api/t3-connect/${operation}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      );
      expect(response.status).toBe(410);
      expect(await response.text()).toBe("");
    }
  } finally {
    await dispose();
  }
});
