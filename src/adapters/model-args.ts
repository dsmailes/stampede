import { normalizeHarnessKind } from "./harnesses.js";

export function isValidModelName(s: string): boolean {
  return /^[A-Za-z0-9._:\/-]{1,80}$/.test(s);
}

export function modelArgsFor(harness: string, model?: string, effort?: string): { args: string[]; warning?: string } {
  const normalized = normalizeHarnessKind(harness);
  const value = model?.trim();
  if (!value) return { args: [] };
  if (!isValidModelName(value)) return { args: [], warning: `Invalid model name for ${normalized}: ${value}` };
  if (normalized === "claude" || normalized === "agy") return { args: ["--model", value] };
  if (normalized === "codex") return { args: ["-m", value, ...(effort && ["low", "medium", "high"].includes(effort) ? ["-c", `model_reasoning_effort=${effort}`] : [])] };
  return { args: [], warning: `Model selection is unsupported for harness '${normalized}'.` };
}
