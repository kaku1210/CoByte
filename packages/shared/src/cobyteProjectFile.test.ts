import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { parseCoByteProjectFile, CoByteProjectFileFromJson } from "./cobyteProjectFile.ts";

const decodeJson = Schema.decodeUnknownSync(CoByteProjectFileFromJson);

describe("CoByteProjectFileFromJson", () => {
  it("decodes lenient JSONC with comments and trailing commas", () => {
    const decoded = decodeJson(`{
      // team scripts
      "iconPath": "assets/logo.svg",
      "scripts": [
        { "name": "Dev", "command": "pnpm dev", "stopOnSettle": true, },
      ],
    }`);

    expect(decoded.iconPath).toBe("assets/logo.svg");
    expect(decoded.scripts?.[0]).toEqual({ name: "Dev", command: "pnpm dev", stopOnSettle: true });
  });
});

describe("parseCoByteProjectFile", () => {
  it("reads project defaults from JSONC with a URL in a block comment", () => {
    expect(
      parseCoByteProjectFile(`{
        /* See https://cobyte.didyou.eat/schema/cobyte.json */
        "defaultThreadEnvMode": "worktree"
      }`),
    ).toEqual({ defaultThreadEnvMode: "worktree" });
  });
});
