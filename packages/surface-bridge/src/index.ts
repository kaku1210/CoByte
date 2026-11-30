import type { UiModuleHostCapabilities } from "@cobyte/plugin-ui-renderer/moduleProtocol";

export interface SurfaceEvents {
  "surface.notify": { readonly title: string; readonly threadId?: string };
  "surface.liveStatus": { readonly running: number; readonly pending: number };
  "surface.widget": { readonly title: string; readonly value: string };
}

export interface SurfaceCapabilities extends UiModuleHostCapabilities {
  readonly supports: readonly (keyof SurfaceEvents)[];
}

/** Advertise only the capabilities both the host and this surface implement. */
export function negotiateSurface(
  host: SurfaceCapabilities,
  supported: readonly (keyof SurfaceEvents)[],
): SurfaceCapabilities {
  return {
    ...host,
    supports: host.supports.filter((capability) => supported.includes(capability)),
  };
}
