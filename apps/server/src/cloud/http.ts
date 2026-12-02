import { EnvironmentHttpApi } from "@cobyte/contracts";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

// Older clients may still call this group. None of its endpoints can issue credentials.
const gone = () => Effect.succeed(HttpServerResponse.empty({ status: 410 }));

export const layer = HttpApiBuilder.group(EnvironmentHttpApi, "connect", (handlers) =>
  handlers
    .handleRaw("linkProof", gone)
    .handleRaw("relayConfig", gone)
    .handleRaw("linkState", gone)
    .handleRaw("checkReachability", gone)
    .handleRaw("unlink", gone)
    .handleRaw("preferences", gone)
    .handleRaw("liveActivityPreference", gone)
    .handleRaw("health", gone)
    .handleRaw("cobyteMintCredential", gone),
);
