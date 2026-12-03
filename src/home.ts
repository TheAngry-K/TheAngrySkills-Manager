import os from "node:os";
import path from "node:path";

export function hostHome(): string {
  return path.resolve(os.homedir());
}

export function trustedAccountHome(): string | null {
  try {
    const home = os.userInfo().homedir;
    return home && path.isAbsolute(home) ? home : null;
  } catch {
    return null;
  }
}
