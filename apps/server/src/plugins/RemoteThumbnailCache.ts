// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- The host stores bounded, revision-keyed thumbnails beside its other local caches.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const owned = /^[a-f0-9]{64}-w360\.webp$/u;
const maxBytes = 40 * 1024;

/** At most 256 completed WebPs (10 MiB). File mtimes preserve access order across host restarts. */
export class RemoteThumbnailCache {
  private pending: Promise<void> = Promise.resolve();
  private readonly directory: string;
  private readonly limit: number;
  constructor(directory: string, limit = 256) {
    this.directory = directory;
    this.limit = limit;
  }

  private name(revision: string) {
    return NodeCrypto.createHash("sha256").update(revision).digest("hex") + "-w360.webp";
  }

  async read(revision: string): Promise<Uint8Array | undefined> {
    const file = NodePath.join(this.directory, this.name(revision));
    try {
      const bytes = await NodeFSP.readFile(file);
      const now = new Date();
      await NodeFSP.utimes(file, now, now);
      return bytes;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    }
  }

  write(revision: string, bytes: Uint8Array): Promise<void> {
    if (!bytes.length || bytes.length > maxBytes) throw new Error("Invalid thumbnail size");
    const save = this.pending.then(async () => {
      await NodeFSP.mkdir(this.directory, { recursive: true, mode: 0o700 });
      const name = this.name(revision);
      const entries = (await NodeFSP.readdir(this.directory)).filter(
        (item) => item !== name && owned.test(item),
      );
      if (entries.length >= this.limit) {
        const dated = await Promise.all(
          entries.map(async (item) => {
            const file = NodePath.join(this.directory, item);
            return { file, mtime: (await NodeFSP.stat(file)).mtimeMs };
          }),
        );
        dated.sort((a, b) => a.mtime - b.mtime);
        for (const { file } of dated.slice(0, entries.length - this.limit + 1))
          await NodeFSP.unlink(file);
      }
      const temporary = NodePath.join(this.directory, NodeCrypto.randomUUID() + ".tmp");
      try {
        await NodeFSP.writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
        await NodeFSP.rename(temporary, NodePath.join(this.directory, name));
      } finally {
        await NodeFSP.rm(temporary, { force: true });
      }
    });
    // The caller receives each failure. A failed disk operation must not poison the next write.
    this.pending = save.catch(() => {});
    return save;
  }
}
