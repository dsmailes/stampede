import { parseResourceRange } from "../resources.js";

export const RISKS = ["low", "medium", "high"] as const;
export type Risk = (typeof RISKS)[number];

export interface TaskContract {
  id: string;
  title: string;
  objective: string;
  depends_on: string[];
  write_scope: string[];
  read_scope: string[];
  acceptance_criteria: string[];
  validation_commands: string[];
  preferred_harness: string;
  required_skills: string[];
  risk: Risk;
  model?: string;
  effort?: "low" | "medium" | "high";
  fallback_harnesses?: string[];
  /**
   * Names of plan resources this task uses exclusively. Its title/objective keep their
   * {{resource:NAME}} placeholders until launch, when a free value is assigned per need.
   */
  needs?: string[];
  /** The plan's declared resources (name -> value or "A-B" range); set for tasks with needs. */
  resources?: Record<string, string>;
}

const STRING_FIELDS = ["id", "title", "objective", "preferred_harness"] as const;
export const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const ARRAY_FIELDS = [
  "depends_on",
  "write_scope",
  "read_scope",
  "acceptance_criteria",
  "validation_commands",
  "required_skills",
] as const;

/** Returns a reason if the glob is unsafe, else null. `requireLiteralRoot` demands a literal first path segment. */
export function unsafeGlobReason(glob: string, requireLiteralRoot = false): string | null {
  const g = glob.trim();
  if (g === "") return "empty glob";
  if (g.startsWith("/") || g.startsWith("~") || /^[A-Za-z]:[\\/]/.test(g)) return "absolute path";
  if (g.includes("\\")) return "backslash in glob";
  if (g.split("/").includes("..")) return "'..' traversal";
  const norm = g.replace(/^(\.\/)+/, "");
  if (norm === "" || norm === "." || /^(\*+\/)*\*+\/?$/.test(norm)) return "matches whole repo";
  const segs = norm.split("/");
  if (segs.some((s) => s.includes("**") && s !== "**")) return "'**' must be a whole path segment";
  if (requireLiteralRoot && /[*?[]/.test(segs[0]!)) return "first path segment must be literal (no * ? [)";
  return null;
}

/** Pure validation of a set of contracts. Returns a list of error messages (empty = valid). */
export function validate(input: unknown): string[] {
  const errors: string[] = [];
  const list = Array.isArray(input) ? input : [input];
  const seen = new Set<string>();
  list.forEach((raw, i) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      errors.push(`[${i}]: contract must be an object`);
      return;
    }
    const c = raw as Record<string, unknown>;
    const label = typeof c.id === "string" && c.id ? c.id : `[${i}]`;
    const err = (m: string) => errors.push(`${label}: ${m}`);
    for (const f of STRING_FIELDS) {
      if (typeof c[f] !== "string" || (c[f] as string).trim() === "") err(`missing or empty field '${f}'`);
    }
    for (const f of ARRAY_FIELDS) {
      const v = c[f];
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) err(`field '${f}' must be an array of strings`);
    }
    if (typeof c.id === "string" && c.id) {
      if (!TASK_ID_RE.test(c.id) || c.id.includes("..")) {
        err(`invalid id '${c.id}' (must match ${TASK_ID_RE} without '..')`);
      }
      if (seen.has(c.id)) err("duplicate id");
      seen.add(c.id);
    }
    if (!RISKS.includes(c.risk as Risk)) err(`unknown risk '${String(c.risk)}'`);
    if (c.model !== undefined && (typeof c.model !== "string" || (c.model.trim() !== "" && !/^[A-Za-z0-9._:\/-]{1,80}$/.test(c.model.trim())))) err("field 'model' must be a valid model name");
    if (c.effort !== undefined && !["low", "medium", "high"].includes(String(c.effort))) err("field 'effort' must be low, medium, or high");
    if (c.fallback_harnesses !== undefined && (!Array.isArray(c.fallback_harnesses) || c.fallback_harnesses.some((h) => typeof h !== "string" || !h.trim()))) err("field 'fallback_harnesses' must be an array of harness names");
    if (c.resources !== undefined) {
      if (!c.resources || typeof c.resources !== "object" || Array.isArray(c.resources)) {
        err("field 'resources' must be an object mapping names to string values");
      } else {
        for (const [name, v] of Object.entries(c.resources as Record<string, unknown>)) {
          if (typeof v !== "string" || v === "") { err(`resource '${name}' must be a non-empty string`); continue; }
          try { parseResourceRange(v); } catch (e) { err(`resource '${name}' value '${v}' is an invalid range: ${(e as Error).message}`); }
        }
      }
    }
    if (c.needs !== undefined) {
      if (!Array.isArray(c.needs) || c.needs.some((n) => typeof n !== "string" || !n)) {
        err("field 'needs' must be an array of resource names");
      } else {
        if (new Set(c.needs).size !== c.needs.length) err("field 'needs' must not repeat a resource");
        const declared = c.resources && typeof c.resources === "object" ? (c.resources as Record<string, unknown>) : {};
        for (const n of c.needs as string[]) {
          if (!Object.prototype.hasOwnProperty.call(declared, n)) err(`needs names unknown resource '${n}'`);
        }
      }
    }
    if (Array.isArray(c.write_scope)) {
      if (c.write_scope.length === 0) err("write_scope must not be empty");
      for (const g of c.write_scope) {
        if (typeof g === "string") {
          const r = unsafeGlobReason(g, true);
          if (r) err(`unsafe write_scope glob '${g}': ${r}`);
        }
      }
    }
    if (Array.isArray(c.read_scope)) {
      for (const g of c.read_scope) {
        if (typeof g === "string") {
          const r = unsafeGlobReason(g);
          if (r && r !== "matches whole repo") err(`unsafe read_scope glob '${g}': ${r}`);
        }
      }
    }
    if (Array.isArray(c.depends_on) && typeof c.id === "string" && c.depends_on.includes(c.id)) {
      err("task depends on itself");
    }
  });
  return errors;
}
