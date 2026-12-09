import { EnvironmentId, ProviderInstanceId, ScheduledTaskId } from "@cobyte/contracts";
import { Outlet, createFileRoute, useLocation } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

import { SettingsScopeProvider } from "../components/settings/SettingsScopeContext";
import { SETTINGS_DEVICE_ONLY_PATHS } from "../components/settings/SettingsScopeSentence";
import type { SettingsScopeSearch } from "../components/settings/settingsScope";
import {
  retainSettingsScope,
  validateSettingsRouteSearch,
} from "../components/settings/settingsScopeNavigation";
import { V2SettingsSurface } from "../components/settings/v2/V2SettingsSurface";
import { useCloseAppModal } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { resolveV2SettingsDeepLink } from "../lib/v2SettingsDeepLinkResolver";

export interface SettingsRouteSearch extends SettingsScopeSearch {
  readonly environmentId?: EnvironmentId;
  readonly instanceId?: ProviderInstanceId;
  readonly taskId?: ScheduledTaskId;
}

function readOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function validateV2SettingsRouteSearch(raw: Record<string, unknown>): SettingsRouteSearch {
  const base = validateSettingsRouteSearch(raw);
  const environmentId = readOptionalNonEmptyString(raw.environmentId);
  const instanceId = readOptionalNonEmptyString(raw.instanceId);
  const taskId = readOptionalNonEmptyString(raw.taskId);
  return {
    ...base,
    ...(environmentId !== undefined ? { environmentId: EnvironmentId.make(environmentId) } : {}),
    ...(instanceId !== undefined ? { instanceId: ProviderInstanceId.make(instanceId) } : {}),
    ...(taskId !== undefined ? { taskId: ScheduledTaskId.make(taskId) } : {}),
  };
}

function SettingsRouteLayout() {
  const rawSearch = Route.useSearch();
  const navigate = Route.useNavigate();
  const location = useLocation();
  const closeAppModal = useCloseAppModal();

  const resolved = resolveV2SettingsDeepLink({
    pathname: location.pathname,
    search: location.searchStr || rawSearch,
    hash: location.hash,
  });

  const activeCategoryRef = useRef(resolved.category);
  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- keeps latest resolved category available to synchronous onCategoryChange+onAnchorChange callbacks
  useEffect(() => {
    activeCategoryRef.current = resolved.category;
  }, [resolved.category]);

  const isSingleEnvironment =
    resolved.category === "models-agents" && resolved.section === "providers";
  const isDeviceOnly = SETTINGS_DEVICE_ONLY_PATHS.has(resolved.canonicalLegacyPath);

  const resolvedEnvironmentId =
    rawSearch.environmentId !== undefined
      ? EnvironmentId.make(rawSearch.environmentId)
      : resolved.search.environmentId !== undefined
        ? EnvironmentId.make(resolved.search.environmentId)
        : undefined;
  const providerInstanceId =
    rawSearch.instanceId !== undefined
      ? ProviderInstanceId.make(rawSearch.instanceId)
      : resolved.search.instanceId !== undefined
        ? ProviderInstanceId.make(resolved.search.instanceId)
        : undefined;
  const scheduledTaskId =
    rawSearch.taskId !== undefined ? ScheduledTaskId.make(rawSearch.taskId) : undefined;

  return (
    <SidebarInset className="h-svh min-h-0 overflow-hidden md:h-dvh">
      <SettingsScopeProvider
        search={rawSearch}
        singleEnvironment={isSingleEnvironment}
        deviceOnly={isDeviceOnly}
        onChange={(next) => {
          void navigate({
            to: "/settings/$",
            params: { _splat: activeCategoryRef.current },
            search: () => ({
              project: next.project,
              machine: next.machine,
              checkout: next.checkout,
            }),
            hash: resolved.explicitHash ?? "",
            resetScroll: false,
          });
        }}
      >
        <V2SettingsSurface
          activeCategory={resolved.category}
          activeAnchor={resolved.hash}
          onCategoryChange={(nextCategory) => {
            activeCategoryRef.current = nextCategory;
            void navigate({
              to: "/settings/$",
              params: { _splat: nextCategory },
              search: (prev) => ({
                project: prev.project,
                machine: prev.machine,
                checkout: prev.checkout,
              }),
              hash: "",
              resetScroll: false,
            });
          }}
          onAnchorChange={(nextAnchor) => {
            void navigate({
              to: "/settings/$",
              params: { _splat: activeCategoryRef.current },
              search: (prev) => ({
                project: prev.project,
                machine: prev.machine,
                checkout: prev.checkout,
                ...(prev.environmentId ? { environmentId: prev.environmentId } : {}),
                ...(prev.instanceId ? { instanceId: prev.instanceId } : {}),
                ...(prev.taskId ? { taskId: prev.taskId } : {}),
              }),
              hash: nextAnchor ?? "",
              resetScroll: false,
            });
          }}
          onClose={() => void closeAppModal()}
          environmentId={resolvedEnvironmentId}
          providerInstanceId={providerInstanceId}
          scheduledTaskId={scheduledTaskId}
          className="h-full min-h-0 flex-1"
        />
        <Outlet />
      </SettingsScopeProvider>
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/settings")({
  validateSearch: validateV2SettingsRouteSearch,
  search: { middlewares: [retainSettingsScope] },
  component: SettingsRouteLayout,
});
