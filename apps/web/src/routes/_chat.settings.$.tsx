import { createFileRoute } from "@tanstack/react-router";

/**
 * Catch-all child route for `/settings/*`.
 * All 25 legacy sub-routes, historical aliases, and direct V2 category slugs are
 * resolved deterministically inside `_chat.settings.tsx` via `resolveV2SettingsDeepLink`.
 */
export const Route = createFileRoute("/_chat/settings/$")({
  component: () => null,
});
