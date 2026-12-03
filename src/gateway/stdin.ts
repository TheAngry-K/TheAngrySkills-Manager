/** What `enroll --json` prints is a few hundred bytes; anything near this size is not that. */
export const maxIdentityBytes = 64 * 1024;

/** Reads a stream to its end, but no more than `limit` bytes, and reports a read error instead of throwing it. */
export function readLimited(stream: NodeJS.ReadableStream, limit: number): Promise<{ kind: "ok"; text: string } | { kind: "too_large" } | { kind: "failed" }> {
  return new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    // The first outcome stands: a promise ignores any later resolve, and removing the data listener again is harmless.
    const finish = (result: { kind: "ok"; text: string } | { kind: "too_large" } | { kind: "failed" }) => {
      stream.removeAllListeners("data");
      resolve(result);
    };
    stream.on("data", (chunk: Buffer | string) => {
      const piece = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += piece.length;
      if (size > limit) { finish({ kind: "too_large" }); (stream as NodeJS.ReadStream).destroy?.(); return; }
      chunks.push(piece);
    });
    stream.on("end", () => finish({ kind: "ok", text: Buffer.concat(chunks).toString("utf8") }));
    stream.on("error", () => finish({ kind: "failed" }));
    stream.on("close", () => finish({ kind: "ok", text: Buffer.concat(chunks).toString("utf8") }));
  });
}
