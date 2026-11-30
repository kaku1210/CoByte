import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;

function normalizeConfiguredBaseDir(cobyteHome: Option.Option<string>): Option.Option<string> {
  if (Option.isNone(cobyteHome)) {
    return Option.none();
  }
  const trimmed = cobyteHome.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly cobyteHome: Option.Option<string>;
}): string {
  return Option.getOrElse(normalizeConfiguredBaseDir(input.cobyteHome), () =>
    // Isolated from ~/.cobyte and ~/.cobyte so CoByte can run side by side without touching existing T3 data.
    input.joinPath(input.homeDirectory, ".cobyte"),
  );
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly cobyteHome: Option.Option<string>;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.cobyteHome));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}
