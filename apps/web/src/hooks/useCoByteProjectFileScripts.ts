import {
  COBYTE_PROJECT_FILE_NAME,
  type EnvironmentId,
  type CoByteProjectFile,
  type CoByteProjectFileScript,
} from "@cobyte/contracts";
import { parseCoByteProjectFile } from "@cobyte/shared/cobyteProjectFile";

import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<CoByteProjectFileScript> = [];

export interface CoByteProjectFileState {
  status: "loading" | "missing" | "invalid" | "valid";
  file: CoByteProjectFile | null;
  scripts: ReadonlyArray<CoByteProjectFileScript>;
}

export function useCoByteProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
): CoByteProjectFileState {
  const query = useProjectFileQuery(
    environmentId,
    cwd ?? "",
    COBYTE_PROJECT_FILE_NAME,
    cwd !== null,
  );
  const contents = query.data && !query.data.truncated ? query.data.contents : null;
  const isPending = query.isPending;
  if (contents === null) {
    return {
      status: isPending ? "loading" : "missing",
      file: null,
      scripts: NO_SCRIPTS,
    } as const;
  }
  const file = parseCoByteProjectFile(contents);
  if (file === null) {
    return { status: "invalid", file: null, scripts: NO_SCRIPTS } as const;
  }
  return { status: "valid", file, scripts: file.scripts ?? NO_SCRIPTS } as const;
}

export function useCoByteProjectFileScripts(
  environmentId: EnvironmentId,
  cwd: string | null,
): ReadonlyArray<CoByteProjectFileScript> {
  return useCoByteProjectFileState(environmentId, cwd).scripts;
}
