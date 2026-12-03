import type { Allow, VaultSkill } from "../vault/skills.js";
import { nothing } from "./scope.js";

/**
 * What one agent of a harness can see, as that harness decides it: OpenClaw gives each agent its own skill list, and hides skills a
 * person must start by name. The harness sends it with each call under `_meta`. It can only take skills away from what the scope
 * allows, never add any, so the harness needs no more trust to send it than it already has.
 */
export const viewKey = "theangryskills/view";
export type View = { only: ReadonlySet<string> | null; except: ReadonlySet<string>; modelInvocable: boolean };

const maxNames = 4000;
const names = (value: unknown): Set<string> | null =>
  Array.isArray(value) && value.length <= maxNames && value.every((item) => typeof item === "string") ? new Set(value as string[]) : null;

/** The view a request carries, null when it carries none, or "invalid" for one that cannot be read. */
export function parseView(params: unknown): View | null | "invalid" {
  const meta = params && typeof params === "object" && !Array.isArray(params) ? (params as { _meta?: unknown })._meta : undefined;
  const raw = meta && typeof meta === "object" && !Array.isArray(meta) ? (meta as Record<string, unknown>)[viewKey] : undefined;
  if (raw === undefined) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "invalid";
  const row = raw as { only?: unknown; except?: unknown; model_invocable?: unknown };
  const only = row.only === undefined ? null : names(row.only);
  const except = row.except === undefined ? new Set<string>() : names(row.except);
  if ((row.only !== undefined && !only) || !except || (row.model_invocable !== undefined && typeof row.model_invocable !== "boolean")) return "invalid";
  return { only, except, modelInvocable: row.model_invocable === true };
}

const agentPattern = /^[a-z0-9_-]{1,64}$/;

/** The agent a view belongs to, when the harness names one (OpenClaw does); null otherwise. Used only to attribute use. */
export function agentOf(params: unknown): string | null {
  const meta = params && typeof params === "object" && !Array.isArray(params) ? (params as { _meta?: unknown })._meta : undefined;
  const raw = meta && typeof meta === "object" && !Array.isArray(meta) ? (meta as Record<string, unknown>)[viewKey] : undefined;
  const agent = raw && typeof raw === "object" ? (raw as { agent?: unknown }).agent : undefined;
  return typeof agent === "string" && agentPattern.test(agent) ? agent : null;
}

/** The scope's allow narrowed by the view. A skill is named by its own name, as the harness knows it, or by its folder. */
export function narrow(allow: Allow, view: View | null | "invalid"): Allow {
  if (view === null) return allow;
  if (view === "invalid") return nothing; // a restriction that cannot be read never widens to everything
  const named = (set: ReadonlySet<string>, skill: VaultSkill) => set.has(skill.name) || set.has(skill.folder);
  return (skill) => allow(skill)
    && (!view.modelInvocable || skill.modelInvocable)
    && (view.only === null || named(view.only, skill))
    && !named(view.except, skill);
}
