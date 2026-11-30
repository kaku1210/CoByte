import {
  COBYTE_PROJECT_FILE_NAME,
  type EnvironmentId,
  type ProjectReadFileResult,
  type CoByteProjectFile,
} from "@cobyte/contracts";
import { parseCoByteProjectFile } from "@cobyte/shared/cobyteProjectFile";
import { executeAtomQuery } from "@cobyte/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";

import {
  getProjectFileQueryAtom,
  resolveProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";

function toCoByteProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  result: ProjectReadFileResult | null,
): CoByteProjectFile | null {
  const data = resolveProjectFileQueryData(
    environmentId,
    workspaceRoot,
    COBYTE_PROJECT_FILE_NAME,
    result,
  );
  if (data === null || data.exists === false || data.truncated) return null;
  return parseCoByteProjectFile(data.contents);
}

export async function readCoByteProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): Promise<CoByteProjectFile | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    getProjectFileQueryAtom(environmentId, workspaceRoot, COBYTE_PROJECT_FILE_NAME),
    { reportDefect: false, reportFailure: false },
  );
  return toCoByteProjectFile(
    environmentId,
    workspaceRoot,
    result._tag === "Success" ? result.value : null,
  );
}

/** The project's cobyte.json from an earlier read, or `undefined` when none has loaded yet. */
export function peekCoByteProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): CoByteProjectFile | null | undefined {
  const result = appAtomRegistry.get(
    getProjectFileQueryAtom(environmentId, workspaceRoot, COBYTE_PROJECT_FILE_NAME),
  );
  return AsyncResult.isSuccess(result)
    ? toCoByteProjectFile(environmentId, workspaceRoot, result.value)
    : undefined;
}
