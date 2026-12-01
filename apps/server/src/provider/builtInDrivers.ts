import { AcpRegistryDriver, type AcpRegistryDriverEnv } from "@cobyte/provider-acp-registry/server";
import { AntigravityDriver, type AntigravityDriverEnv } from "./Drivers/AntigravityDriver.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import type { CursorDriverEnv } from "@cobyte/provider-cursor/server";
import type { FxDriverEnv } from "@cobyte/provider-fx/server";
import type { GrokDriver, GrokDriverEnv } from "@cobyte/provider-grok/server";
import type { OpenCodeDriver, OpenCodeDriverEnv } from "@cobyte/provider-opencode/server";
import type { MuseDriverEnv } from "@cobyte/provider-muse/server";
import type { PiDriver, PiDriverEnv } from "@cobyte/provider-pi/server";
import type {
  AnyProviderDriver,
  ProviderUsageReaderEnv,
} from "@cobyte/provider-core/server/driver";
import type { KiroDriverEnv } from "@cobyte/provider-kiro/server";

import type { CursorAgentSdkRunner } from "@cobyte/provider-cursor/server/CursorAgentSdk";
import type { CursorSdk } from "@cobyte/provider-cursor/server/CursorSdk";
import type { OpenCodeRuntime } from "@cobyte/provider-opencode/server/OpenCodeRuntime";
import type { ProviderHost } from "@cobyte/provider-core/server/ProviderHost";

export type BuiltInDriversEnv =
  | AcpRegistryDriverEnv
  | AntigravityDriverEnv
  | ClaudeDriverEnv
  | CodexDriverEnv
  | Exclude<CursorDriverEnv, CursorAgentSdkRunner | CursorSdk>
  | FxDriverEnv
  | GrokDriverEnv
  | KiroDriverEnv
  | Exclude<OpenCodeDriverEnv, OpenCodeRuntime>
  | PiDriverEnv
  | MuseDriverEnv;

export const BUILT_IN_DRIVERS: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>> = [
  CodexDriver,
  ClaudeDriver,
  AntigravityDriver,
  AcpRegistryDriver,
];

export type BuiltInUsageReadersEnv =
  | ProviderUsageReaderEnv<typeof AcpRegistryDriver>
  | ProviderUsageReaderEnv<typeof ClaudeDriver>
  | ProviderUsageReaderEnv<typeof CodexDriver>
  | ProviderUsageReaderEnv<typeof GrokDriver>
  | ProviderUsageReaderEnv<typeof OpenCodeDriver>
  | ProviderUsageReaderEnv<typeof AntigravityDriver>
  | ProviderHost
  | ProviderUsageReaderEnv<typeof PiDriver>;

/** Order matters: aggregation keeps the first duplicate record. */
export const BUILT_IN_USAGE_DRIVERS: ReadonlyArray<
  AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>
> = [ClaudeDriver, CodexDriver, AntigravityDriver, AcpRegistryDriver];
