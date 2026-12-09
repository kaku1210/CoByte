import "~/index.css";

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ExternalTunnelStatus,
} from "@cobyte/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ExternalTunnelSettings } from "./ExternalTunnelSettings";

const ENV_ID = EnvironmentId.make("env-tunnel-ui-test");

let currentStatus: ExternalTunnelStatus = {
  configured: true,
  running: false,
  pid: null,
  startedAt: null,
  entryPath: "~/.cobyte/tunnel/cobyte-tunnel.ps1",
  healthUrl: "https://pc.example.com/.well-known/cobyte/environment",
  logPath: "~/.cobyte/tunnel/logs/cobyte-tunnel.log",
  healthState: "healthy",
  healthLatencyMs: 42,
  healthStatusCode: 200,
  lastCheckedAt: "2026-12-09T05:00:00.000Z",
  alert: null,
  recentLogs: [],
  autoStartPaused: false,
};

const mockAction = vi.fn(async () => AsyncResult.success(currentStatus));

vi.mock("../../state/environments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/environments")>();
  return {
    ...actual,
    usePrimaryEnvironmentId: () => ENV_ID,
    usePrimaryEnvironment: () => null,
    useEnvironments: () => ({ environments: [] }),
  };
});

vi.mock("../../state/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/session")>();
  return {
    ...actual,
    useEnvironmentScope: () => true,
  };
});

vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettingsAvailable: () => true,
  useUpdateEnvironmentSettings: () => vi.fn(async () => {}),
}));

vi.mock("./settingsSearch", () => ({
  useSearchableSetting: () => (id: string) => ({ id, title: id }),
  useSettingsSearchTarget: () => undefined,
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: currentStatus,
    isLoading: false,
    error: null,
  }),
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mockAction,
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: () => DEFAULT_SERVER_SETTINGS,
  };
});

describe("ExternalTunnelSettings unmanaged healthy and auto-start paused states (V3)", () => {
  it("shows 'Active (external)', enables Stop, and disables Start when healthy externally and not paused", async () => {
    using _reset = { [Symbol.dispose]: () => mockAction.mockClear() };
    currentStatus = {
      ...currentStatus,
      running: false,
      healthState: "healthy",
      autoStartPaused: false,
    };

    await using _screen = await render(<ExternalTunnelSettings />);

    await expect.element(page.getByText("Active (external)")).toBeVisible();
    await expect.element(page.getByText("Stopped")).not.toBeInTheDocument();
    await expect.element(page.getByText("Auto-start paused")).not.toBeInTheDocument();

    const startBtn = page.getByRole("button", { name: "Start", exact: true });
    const stopBtn = page.getByRole("button", { name: "Stop", exact: true });
    await expect.element(startBtn).toBeDisabled();
    await expect.element(stopBtn).toBeEnabled();
  });

  it("shows 'Active (external)' + 'Auto-start paused', enables Start, and disables Stop after pausing when external tunnel stays online", async () => {
    currentStatus = {
      ...currentStatus,
      running: false,
      healthState: "healthy",
      autoStartPaused: true,
    };

    await using _screen = await render(<ExternalTunnelSettings />);

    await expect.element(page.getByText("Active (external)")).toBeVisible();
    await expect.element(page.getByText("Auto-start paused")).toBeVisible();

    const startBtn = page.getByRole("button", { name: "Start", exact: true });
    const stopBtn = page.getByRole("button", { name: "Stop", exact: true });
    await expect.element(startBtn).toBeEnabled();
    await expect.element(stopBtn).toBeDisabled();
  });

  it("Finding 11: shows 'Stopped' + 'Auto-start paused' (never stale 'Active (external)') after stop when post-stop health is unknown/offline", async () => {
    currentStatus = {
      ...currentStatus,
      running: false,
      healthState: "unknown",
      healthLatencyMs: null,
      healthStatusCode: null,
      autoStartPaused: true,
      alert: null,
    };

    await using _screen = await render(<ExternalTunnelSettings />);

    await expect.element(page.getByText("Stopped")).toBeVisible();
    await expect.element(page.getByText("Auto-start paused")).toBeVisible();
    await expect.element(page.getByText("Active (external)")).not.toBeInTheDocument();

    const startBtn = page.getByRole("button", { name: "Start", exact: true });
    const stopBtn = page.getByRole("button", { name: "Stop", exact: true });
    await expect.element(startBtn).toBeEnabled();
    await expect.element(stopBtn).toBeDisabled();
  });

  it("Round-2 Finding 10: shows 'Active (external)' with BOTH Start and Stop disabled when only healthUrl is configured without entryPath", async () => {
    currentStatus = {
      ...currentStatus,
      entryPath: "",
      logPath: "",
      running: false,
      healthState: "healthy",
      healthLatencyMs: 25,
      healthStatusCode: 200,
      autoStartPaused: false,
      alert: null,
    };

    await using _screen = await render(<ExternalTunnelSettings />);

    await expect.element(page.getByText("Active (external)")).toBeVisible();
    await expect.element(page.getByText("Auto-start paused")).not.toBeInTheDocument();

    const startBtn = page.getByRole("button", { name: "Start", exact: true });
    const stopBtn = page.getByRole("button", { name: "Stop", exact: true });
    await expect.element(startBtn).toBeDisabled();
    await expect.element(stopBtn).toBeDisabled();
  });
});
