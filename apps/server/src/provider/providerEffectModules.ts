import * as EffectModules from "effect";
import * as EffectCrypto from "effect/crypto";
import * as EffectEncoding from "effect/encoding";
import * as EffectHttp from "effect/http";
import * as EffectHttpApi from "effect/http-api";
import * as EffectObservability from "effect/observability";
import * as EffectProcess from "effect/process";
import * as EffectReactivity from "effect/reactivity";
import * as EffectRpc from "effect/rpc";
import * as EffectSql from "effect/sql";

// The desktop bundles Effect inside the server ASAR. Drivers use the same runtime singletons.
const namespaces = new Map<string, Readonly<Record<string, unknown>>>([
  ["effect", EffectModules],
  ["effect/crypto", EffectCrypto],
  ["effect/encoding", EffectEncoding],
  ["effect/http", EffectHttp],
  ["effect/http-api", EffectHttpApi],
  ["effect/observability", EffectObservability],
  ["effect/process", EffectProcess],
  ["effect/reactivity", EffectReactivity],
  ["effect/rpc", EffectRpc],
  ["effect/sql", EffectSql],
]);

export function providerEffectModule(id: string): unknown {
  const namespace = namespaces.get(id);
  if (namespace) return namespace;
  const split = id.lastIndexOf("/");
  const value = namespaces.get(id.slice(0, split))?.[id.slice(split + 1)];
  if (value === undefined) throw new Error(`Unsupported provider runtime module '${id}'.`);
  return value;
}
