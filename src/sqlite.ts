import { DatabaseSync } from "node:sqlite";

export function openDatabase(file: string, options: { waitMs: number; readOnly?: boolean }): DatabaseSync {
  return new DatabaseSync(file, { readOnly: options.readOnly ?? false, timeout: options.waitMs });
}

export function openMemoryDatabase(): DatabaseSync {
  return new DatabaseSync(":memory:");
}
