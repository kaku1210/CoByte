// @effect-diagnostics nodeBuiltinImport:off -- Verify file times and eviction on a disposable local filesystem.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { RemoteThumbnailCache } from "./RemoteThumbnailCache.ts";

it("retains recent revisions across restarts and bounds concurrent writes", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-thumbnail-"));
  try {
    const cache = new RemoteThumbnailCache(dir, 2);
    const bytes = new Uint8Array([1, 2]);
    await Promise.all([cache.write("a", bytes), cache.write("b", bytes)]);
    for (const file of await NodeFSP.readdir(dir))
      await NodeFSP.utimes(NodePath.join(dir, file), 1, 1);
    const reopened = new RemoteThumbnailCache(dir, 2);
    expect(await reopened.read("a")).toEqual(Buffer.from(bytes));
    await reopened.write("c", bytes);
    expect(await reopened.read("b")).toBeUndefined();
    expect(await reopened.read("c")).toEqual(Buffer.from(bytes));
    expect(await NodeFSP.readdir(dir)).toHaveLength(2);
    expect(() => reopened.write("oversize", new Uint8Array(40 * 1024 + 1))).toThrow();
  } finally {
    await NodeFSP.rm(dir, { recursive: true });
  }
});
