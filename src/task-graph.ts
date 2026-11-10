import { validate, type TaskContract } from "./storage/contract.js";
import type { TaskRecord, TaskState } from "./storage/store.js";

/**
 * Validate a set of TaskContracts as a dependency DAG:
 * - Reuses contract.validate (schema, TASK_ID_RE, duplicate ids within batch, self-deps, globs)
 * - Rejects empty contract lists
 * - Rejects ids that collide with existingIds (when adding to an existing store)
 * - Rejects missing dependencies (not in batch and not in existingIds)
 * - Rejects dependency cycles (DFS 3-color cycle detection)
 */
export function validateDag(input: unknown, existingIds?: Iterable<string>): string[] {
  if (!Array.isArray(input)) {
    const base = validate(input);
    if (base.length) return base;
    return validateDag([input], existingIds);
  }
  if (input.length === 0) {
    return ["task graph must contain at least one contract"];
  }

  const errors = validate(input);
  const existing = new Set<string>(existingIds ?? []);
  const byId = new Map<string, TaskContract>();

  for (const raw of input) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const c = raw as TaskContract;
    if (typeof c.id === "string" && c.id) {
      if (existing.has(c.id)) {
        errors.push(`${c.id}: duplicate id (already exists)`);
      }
      if (!byId.has(c.id)) {
        byId.set(c.id, c);
      }
    }
  }

  for (const [id, c] of byId) {
    if (!Array.isArray(c.depends_on)) continue;
    const seenDeps = new Set<string>();
    for (const dep of c.depends_on) {
      if (typeof dep !== "string") continue;
      if (seenDeps.has(dep)) {
        errors.push(`${id}: duplicate dependency '${dep}'`);
        continue;
      }
      seenDeps.add(dep);
      if (dep === id) {
        errors.push(`${id}: dependency cycle detected (${id} -> ${id})`);
        continue;
      }
      if (!byId.has(dep) && !existing.has(dep)) {
        errors.push(`${id}: missing dependency '${dep}'`);
      }
    }
  }

  // 3-color DFS across contracts in this batch: 0 = unvisited, 1 = visiting, 2 = visited
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const visit = (id: string): void => {
    color.set(id, 1);
    stack.push(id);
    const c = byId.get(id);
    if (c && Array.isArray(c.depends_on)) {
      for (const dep of c.depends_on) {
        if (typeof dep !== "string" || dep === id || !byId.has(dep)) continue;
        const st = color.get(dep) ?? 0;
        if (st === 1) {
          const idx = stack.indexOf(dep);
          const cyclePath = [...stack.slice(idx), dep].join(" -> ");
          errors.push(`${id}: dependency cycle detected (${cyclePath})`);
        } else if (st === 0) {
          visit(dep);
        }
      }
    }
    stack.pop();
    color.set(id, 2);
  };

  for (const id of byId.keys()) {
    if ((color.get(id) ?? 0) === 0) {
      visit(id);
    }
  }

  return errors;
}

/**
 * Return contracts in topological order (dependencies before dependents),
 * preserving original order among independent tasks. Throws if the DAG is invalid.
 */
export function topologicalOrder(contracts: readonly TaskContract[], existingIds?: Iterable<string>): TaskContract[] {
  const errors = validateDag(contracts, existingIds);
  if (errors.length) {
    throw new Error(`invalid task graph: ${errors.join("; ")}`);
  }
  const existing = new Set<string>(existingIds ?? []);
  const byId = new Map<string, TaskContract>();
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const c of contracts) {
    byId.set(c.id, c);
    inDegree.set(c.id, 0);
    dependents.set(c.id, []);
  }

  for (const c of contracts) {
    for (const dep of c.depends_on) {
      if (existing.has(dep) && !byId.has(dep)) continue;
      inDegree.set(c.id, (inDegree.get(c.id) ?? 0) + 1);
      dependents.get(dep)!.push(c.id);
    }
  }

  const queue: string[] = [];
  for (const c of contracts) {
    if ((inDegree.get(c.id) ?? 0) === 0) queue.push(c.id);
  }

  const ordered: TaskContract[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    ordered.push(byId.get(id)!);
    for (const nextId of dependents.get(id) ?? []) {
      const deg = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, deg);
      if (deg === 0) queue.push(nextId);
    }
  }

  return ordered;
}

/**
 * Return dependency IDs of `contract` that have not yet reached state 'verified' or 'integrated'.
 */
export function unsatisfiedDeps(
  contract: Pick<TaskContract, "depends_on">,
  byId: ReadonlyMap<string, { state: TaskState }>,
): string[] {
  return contract.depends_on.filter((depId) => {
    const st = byId.get(depId)?.state;
    return st !== "verified" && st !== "integrated";
  });
}

/**
 * Compute the set of tasks that are ready to be leased and executed right now:
 * - Task state is 'ready' and unleased (lease_token === null)
 * - Every task ID in contract.depends_on exists in `records` and is in state 'verified'
 */
export function computeReadySet(records: readonly TaskRecord[]): TaskRecord[] {
  const byId = new Map<string, TaskRecord>(records.map((r) => [r.contract.id, r]));
  return records.filter(
    (r) =>
      r.state === "ready" &&
      r.lease_token === null &&
      unsatisfiedDeps(r.contract, byId).length === 0,
  );
}
