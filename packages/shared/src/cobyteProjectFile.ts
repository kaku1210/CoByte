import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { CoByteProjectFile, COBYTE_PROJECT_FILE_SCHEMA_URL } from "@cobyte/contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const CoByteProjectFileFromJson = fromLenientJson(CoByteProjectFile);

const decodeCoByteProjectFile = Schema.decodeExit(CoByteProjectFileFromJson);

export function parseCoByteProjectFile(contents: string): CoByteProjectFile | null {
  const decoded = decodeCoByteProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

export function buildCoByteProjectFileJsonSchema(): Record<string, unknown> {
  const document = Schema.toJsonSchemaDocument(CoByteProjectFile, { onExcessProperty: "error" });
  const jsonSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: COBYTE_PROJECT_FILE_SCHEMA_URL,
    ...document.schema,
  };
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    jsonSchema.$defs = document.definitions;
  }
  return jsonSchema;
}
