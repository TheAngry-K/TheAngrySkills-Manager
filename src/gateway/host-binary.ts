import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { trustedAccountHome } from "../home.js";

export function hostSearchDirs(home: string | null = trustedAccountHome()): string[] {
  const homeDirs = home && path.isAbsolute(home)
    ? [path.join(home, ".openclaw", "bin"), path.join(home, ".local", "bin"), path.join(home, ".npm-global", "bin"), path.join(home, ".bun", "bin")] : [];
  return [...homeDirs, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
}

export async function resolveHostBinary(name: string, dirs: string[] = hostSearchDirs()): Promise<string | null> {
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try {
      if (!(await fs.stat(candidate)).isFile()) continue;
      await fs.access(candidate, constants.X_OK);
      return await fs.realpath(candidate);
    } catch { continue; }
  }
  return null;
}
