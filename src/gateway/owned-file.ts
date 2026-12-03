import { createHash, randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";

/**
 * File primitives for a file another process could touch at any moment (an agent file in a folder the operator shares
 * with every other program): nothing is overwritten or deleted on the strength of an earlier look, and nothing that was
 * moved aside is ever deleted unless it is back where it came from.
 */
const maxBytes = 16 * 1024;

/** A name nobody else can guess (96 random bits): temporary files, claimed entries and lock nonces. */
export const unique = () => `${process.pid}-${randomBytes(12).toString("hex")}`;

export const exists = (file: string) => fs.lstat(file).then(() => true, () => false);

/** Reads a regular file of ours without following a symlink; null when absent, an error when it is anything else. */
export async function readOwned(file: string): Promise<{ text: string } | null> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes || stat.uid !== process.getuid?.()) throw new Error("file_untrusted");
    return { text: await handle.readFile("utf8") };
  } finally {
    await handle.close();
  }
}

export type Identity = { dev: number; ino: number; sha256: string };

const digest = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

/**
 * Creates `file` with `text` only if nothing is there: written privately, then hard-linked into place, which refuses to
 * replace anything. The identity returned is the inode that was written, taken before it was linked, so it can never be
 * a replacement someone slipped in afterwards. Null when something already exists at `file`. No temporary file is left.
 */
export async function createIfAbsent(file: string, text: string): Promise<Identity | null> {
  const temporary = `${file}.tmp-${unique()}`;
  const handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
  try {
    let identity: Identity;
    try {
      await handle.writeFile(text);
      await handle.sync();
      const stat = await handle.stat();
      identity = { dev: stat.dev, ino: stat.ino, sha256: digest(text) };
    } finally {
      await handle.close();
    }
    await fs.link(temporary, file);
    return identity;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw error;
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }
}

/** Removes `file` only if it is still the very file that `identity` describes. */
export async function removeIfSame(file: string, identity: Identity): Promise<void> {
  const now = await fs.lstat(file).catch(() => null);
  if (!now?.isFile() || now.dev !== identity.dev || now.ino !== identity.ino) return;
  const bytes = await fs.readFile(file).catch(() => null);
  if (bytes && digest(bytes) === identity.sha256) await fs.unlink(file).catch(() => undefined);
}

/**
 * Puts a moved-aside thing back at `file`, but never over something that is there now, using only calls that refuse to
 * replace: a regular file goes back with a hard link, a symlink is recreated with symlink() (link() would follow it and
 * rename() would overwrite whatever appeared), and a directory is renamed, which can only ever replace an empty directory.
 * Anything else stays where it is. True once it is back (the held name is then gone); false leaves it at the held name.
 */
export async function restore(held: string, file: string): Promise<boolean> {
  const kind = await fs.lstat(held).catch(() => null);
  if (!kind) return false;
  try {
    if (kind.isFile()) await fs.link(held, file);
    else if (kind.isSymbolicLink()) await fs.symlink(await fs.readlink(held), file);
    else if (kind.isDirectory()) { if (await exists(file)) return false; await fs.rename(held, file); }
    else return false;
  } catch {
    return false;
  }
  await fs.unlink(held).catch(() => undefined);
  return true;
}

/** Deletes a held copy; returns where it is still sitting if it could not be deleted, null once it is gone. */
export async function discard(held: string): Promise<string | null> {
  return fs.unlink(held).then(() => null, (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : held));
}

export type Claim = { held: string; text: string };
export type Unclaimed = { claimed: false; leftAt: string | null };

/**
 * Moves `file` aside atomically, then checks the thing that was actually moved: a regular file of ours that `isOurs`
 * accepts. Whatever an earlier look saw, only a file passing this check is ever changed or deleted by the caller;
 * anything else is put back, and `leftAt` names where it stayed if it could not be.
 */
export async function claim(file: string, isOurs: (text: string) => boolean): Promise<Claim | Unclaimed> {
  const held = `${file}.claim-${unique()}`;
  try {
    await fs.rename(file, held);
  } catch {
    return { claimed: false, leftAt: null };
  }
  const verified = await readOwned(held).catch(() => null);
  if (verified && isOurs(verified.text)) return { held, text: verified.text };
  return { claimed: false, leftAt: (await restore(held, file)) ? null : held };
}

/** The names a claim gives what it moves aside: `<name>.claim-<pid>-<24 hex>`. Anything else called something like it is just a file. */
const claimSuffix = /\.claim-\d+-[0-9a-f]{24}$/;
export const isClaimName = (entry: string) => claimSuffix.test(entry);
export const claimedFrom = (entry: string): string | null => (isClaimName(entry) ? entry.replace(claimSuffix, "") : null);

export type SymlinkClaim = { kind: "claimed"; held: string } | { kind: "absent" } | { kind: "changed"; leftAt: string | null } | { kind: "failed" };

/**
 * Threat model, stated once: this guards against ordinary interleaving with tools that cooperate with the folder (another
 * manager, a harness, the operator) by never acting on a look taken earlier: the entry is moved to a name nobody can guess,
 * verified there, and only then deleted. It does not claim to stop a process of the same user that guesses that name or swaps
 * the folder itself inside the few microseconds in between; such a process can already rewrite the vault and the ledger.
 *
 * Takes the thing at `file` out of the way atomically, then checks that what was moved is the symlink `expectedLink` and
 * nothing else. Only then may the caller delete it (at the held name). Whatever else turns out to have been there (a regular
 * file or folder that replaced the link after an earlier look, another symlink) is put back without replacing anything and
 * reported as changed; `leftAt` names where it stayed if it could not be put back. A plain unlink after a look cannot do this:
 * it would delete whatever is there at that moment.
 */
export async function claimSymlink(file: string, expectedLink: string): Promise<SymlinkClaim> {
  const held = `${file}.claim-${unique()}`;
  try {
    await fs.rename(file, held);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "failed" };
  }
  const stat = await fs.lstat(held).catch(() => null);
  if (stat?.isSymbolicLink() && (await fs.readlink(held).catch(() => null)) === expectedLink) return { kind: "claimed", held };
  return { kind: "changed", leftAt: (await restore(held, file)) ? null : held };
}

export const wasClaimed = (result: Claim | Unclaimed): result is Claim => !("claimed" in result);
