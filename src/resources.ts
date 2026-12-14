// Exclusive plan resources: names, ranges, placeholder substitution, launch-time assignment and
// the prompt lines that tell a worker which values it owns. Shared by plan validation (console.ts),
// the store (atomic assignment at lease time) and the scheduler. No store or coordinator imports.
import { fileURLToPath } from "node:url";

export const MAX_RESOURCE_RANGE_VALUES = 64;
const RANGE_RE = /^(-?\d+)-(-?\d+)$/;
const PLACEHOLDER_RE = /\{\{resource:([^}]+)\}\}/g;

/** The host-wide lock name of a resource value: "<name>-<value>", unsafe chars -> "_", at most 100 chars. */
export function resourceLockName(name: string, value: string): string {
  const raw = `${name}-${value}`;
  return raw.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 100);
}

/** True when the value has the "A-B" range shape (valid or not). */
export function isRangeShaped(value: string): boolean {
  return RANGE_RE.test(value);
}

/**
 * Expand an inclusive integer range "A-B" (A <= B, at most 64 values) to its values in order.
 * Returns null for a scalar value; throws for a range-shaped but invalid value.
 */
export function parseResourceRange(value: string): string[] | null {
  const m = RANGE_RE.exec(value);
  if (!m) return null;
  const start = BigInt(m[1]!);
  const end = BigInt(m[2]!);
  if (start > end) throw new Error(`range start ${start} is greater than end ${end}`);
  if (end - start >= BigInt(MAX_RESOURCE_RANGE_VALUES)) {
    throw new Error(`range has ${end - start + 1n} values (at most ${MAX_RESOURCE_RANGE_VALUES})`);
  }
  return Array.from({ length: Number(end - start + 1n) }, (_, i) => String(start + BigInt(i)));
}

/**
 * Replace {{resource:NAME}} placeholders with values from `resources`. A placeholder naming one of
 * `rangeNames` throws: a range is usable only by a task that lists it in "needs", and then
 * `resources` carries that task's assigned value instead of the range.
 */
export function substituteResources(
  text: string,
  resources: Record<string, string> = {},
  rangeNames: ReadonlySet<string> = new Set(),
): string {
  return text.replace(PLACEHOLDER_RE, (_match, name: string) => {
    const key = name.trim();
    if (rangeNames.has(key)) {
      throw new Error(
        `Resource "${key}" is a range (${resources[key] ?? "A-B"}); a task must list it in "needs" to reference {{resource:${key}}}.`,
      );
    }
    if (Object.prototype.hasOwnProperty.call(resources, key)) return resources[key]!;
    const known = Object.keys(resources);
    throw new Error(`Unknown resource "${key}" in placeholder. Known resources: ${known.length > 0 ? known.join(", ") : "none"}.`);
  });
}

export function defaultLeaseScriptPath(): string {
  return fileURLToPath(new URL("../herdr-app/mods/stampede/bin/stampede-lease", import.meta.url));
}

export function defaultLeaseRoot(): string {
  return process.env.STAMPEDE_LEASE_ROOT || "~/.herdr/leases";
}

function placeholderNames(text: string | undefined, resources: Record<string, string>): string[] {
  const out: string[] = [];
  if (!text) return out;
  for (const m of text.matchAll(PLACEHOLDER_RE)) {
    const k = m[1]!.trim();
    if (Object.prototype.hasOwnProperty.call(resources, k) && !out.includes(k)) out.push(k);
  }
  return out;
}

function determineLockName(
  requestRaw: string,
  titleRaw: string | undefined,
  resources: Record<string, string>,
  needs: readonly string[],
): string {
  if (needs.length === 1) return resourceLockName(needs[0]!, resources[needs[0]!]!);
  const matches = new Set([...placeholderNames(requestRaw, resources), ...placeholderNames(titleRaw, resources)]);
  if (matches.size === 1) {
    const name = [...matches][0]!;
    return resourceLockName(name, resources[name]!);
  }
  const entries = Object.entries(resources);
  if (entries.length === 1) return resourceLockName(entries[0]![0], entries[0]![1]);
  return "<lockName>";
}

/**
 * The two lines appended to a worker request that lists its resources and the lease command.
 * `resources` are the values this task may use (assigned values for its needs). Empty when none.
 */
export function resourceRequestLines(
  resources: Record<string, string>,
  requestRaw: string,
  titleRaw: string | undefined,
  needs: readonly string[] = [],
): string {
  if (Object.keys(resources).length === 0) return "";
  const resList = Object.entries(resources).map(([k, v]) => `${k}=${v}`).join(", ");
  const root = defaultLeaseRoot();
  const lockName = determineLockName(requestRaw, titleRaw, resources, needs);
  const lockHint = needs.length > 1 ? ` (one of: ${needs.map((n) => resourceLockName(n, resources[n]!)).join(", ")})` : "";
  return (
    `Resources for this run (use only these; never another run's or project's): ${resList}\n` +
    `Run every command that uses one under its host-wide lock: sh ${defaultLeaseScriptPath()} --root ${root} ${lockName} -- <command>.${lockHint} Sandboxed harnesses need write access to ${root}.`
  );
}

/** The plan's scalar (non-range) resources. */
export function scalarResources(resources: Record<string, string> = {}): Record<string, string> {
  return Object.fromEntries(Object.entries(resources).filter(([, v]) => !isRangeShaped(v)));
}

export type ResourceAssignment =
  | { ok: true; resources: Record<string, string>; locks: string[] }
  | { ok: false; waitingFor: string };

/**
 * Pick, for each need, the first value of that resource (a range's values in order, or the single
 * value) whose lock name is not in `heldLocks`. Holds are tracked by resourceLockName(name, value),
 * so different resources that share a raw value never collide. If any need has no free value,
 * nothing is assigned. On success, `resources` holds the plan's scalars plus the assigned values.
 */
export function assignTaskResources(
  needs: readonly string[],
  declared: Record<string, string>,
  heldLocks: ReadonlySet<string>,
): ResourceAssignment {
  const assigned = scalarResources(declared);
  const locks: string[] = [];
  for (const name of needs) {
    const value = declared[name];
    if (value === undefined) return { ok: false, waitingFor: `${name} (undeclared)` };
    const choices = parseResourceRange(value) ?? [value];
    const free = choices.find((choice) => !heldLocks.has(resourceLockName(name, choice)));
    if (free === undefined) return { ok: false, waitingFor: `${name}=${value}` };
    assigned[name] = free;
    locks.push(resourceLockName(name, free));
  }
  return { ok: true, resources: assigned, locks };
}

interface ResolvableContract {
  title: string;
  objective: string;
  needs?: string[];
}

/**
 * A contract with needs keeps its {{resource:...}} placeholders until launch. Given the values
 * assigned at lease time, substitute title and objective and append the Resources/lease lines.
 * Contracts without needs (or without an assignment yet) are returned unchanged.
 */
export function resolveContractResources<C extends ResolvableContract>(c: C, assigned: Record<string, string> | null | undefined): C {
  const needs = c.needs ?? [];
  if (needs.length === 0 || !assigned) return c;
  const title = substituteResources(c.title, assigned);
  let objective = substituteResources(c.objective, assigned);
  const lines = resourceRequestLines(assigned, c.objective, c.title, needs);
  if (lines) objective = `${objective.trim()}\n\n${lines}`;
  return { ...c, title, objective };
}
