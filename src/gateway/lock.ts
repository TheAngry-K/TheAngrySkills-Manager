import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { unique } from "./owned-file.js";
import { prepareGatewayDir } from "./registry.js";

/**
 * One exclusive lock file per thing that has a single writer at a time (the type store, a harness's pins). Never taken over:
 * a lock left by a crashed run is reported with its path and removed by the operator, because guessing a lock is stale is
 * how two writers end up both believing they hold it. The returned function releases it, and only if it is still ours.
 * Throws `Error("locked")` with the lock path in `.lock` when someone holds it.
 */
export async function lockFile(gatewayDir: string, fileName: string): Promise<{ release: () => Promise<void>; path: string }> {
  const dir = await prepareGatewayDir(gatewayDir);
  const file = path.join(dir, fileName);
  const text = JSON.stringify({ pid: process.pid, nonce: unique() });
  let handle;
  try {
    handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw Object.assign(new Error("locked"), { lock: file });
    throw error;
  }
  try {
    await handle.writeFile(text);
  } finally {
    await handle.close();
  }
  return {
    path: file,
    release: async () => {
      const current = await fs.readFile(file, "utf8").catch(() => null);
      if (current === text) await fs.unlink(file).catch(() => undefined);
    },
  };
}
