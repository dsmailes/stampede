// Harness capability discovery, native skill inventory, and rate-limit signal detection (Phase 5 — plan.md §8, §9, §10).
// - Discovers native skills on disk without copying or executing untrusted skill files.
// - Never fabricates exact subscription usage percentages; reports inferred capacity states.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type EstimatedCapacity = "available" | "throttled" | "exhausted" | "unknown";

/** All agent harness `--kind` identifiers supported by Herdr (`herdr integration install <kind>`). */
export const HERDR_HARNESS_KINDS = [
  "claude",
  "codex",
  "agy",
  "gemini",
  "cursor",
  "opencode",
  "copilot",
  "cline",
  "amp",
  "droid",
  "kiro",
  "devin",
  "kimi",
  "qwen",
  "grok",
  "hermes",
  "kilo",
  "qodercli",
  "letta",
  "maki",
  "muse",
  "omp",
  "mastracode",
  "pi",
] as const;
export type HerdrHarnessKind = (typeof HERDR_HARNESS_KINDS)[number];

/** User-facing harness names that map onto a Herdr `--kind` (mirrors argvForTask in the desktop mod). */
export const HARNESS_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  antigravity: "agy",
});

/**
 * Trim, lowercase and resolve aliases (e.g. `antigravity` → `agy`).
 * Unknown or custom kinds are returned unchanged apart from trim/lowercase.
 */
export function normalizeHarnessKind(name: string): string {
  const k = name.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(HARNESS_ALIASES, k) ? HARNESS_ALIASES[k]! : k;
}

export interface HarnessCapabilities {
  id: string;
  installed: boolean;
  version?: string;
  ready: boolean;
  reason?: string;
  installedSkills: string[];
  estimatedCapacity: EstimatedCapacity;
}

export interface HarnessAdapterContract {
  readonly id: string;
  detect(): Promise<{ installed: boolean; version?: string }>;
  checkReady(): Promise<{ ready: boolean; reason?: string }>;
  discoverSkills(projectRoot?: string): string[];
  capabilities(projectRoot?: string): Promise<HarnessCapabilities>;
}

export type ProbeRunner = (bin: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export const defaultProbeRunner: ProbeRunner = (bin, args) =>
  new Promise((resolve) => {
    execFile(bin, args, { timeout: 5_000, shell: false }, (err, stdout, stderr) => {
      const code = err
        ? typeof (err as { code?: unknown }).code === "number"
          ? (err as { code: number }).code
          : 1
        : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });

/**
 * Scan native skill directories for directories containing a `SKILL.md` file.
 * Never treats missing skills as installed and never executes or copies skill files.
 */
export function scanSkillDirs(dirs: readonly string[]): string[] {
  const found = new Set<string>();
  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir)) {
        if (entry.startsWith(".")) continue;
        const skillDir = join(dir, entry);
        try {
          if (statSync(skillDir).isDirectory() && existsSync(join(skillDir, "SKILL.md"))) {
            found.add(entry);
          }
        } catch { /* ignore unreadable entry */ }
      }
    } catch { /* ignore unreadable dir */ }
  }
  return [...found].sort();
}

export function defaultSkillSearchDirs(harnessId: string, projectRoot?: string, home: string = homedir()): string[] {
  const dirs: string[] = [];
  if (projectRoot) {
    dirs.push(join(projectRoot, ".agents", "skills"));
    dirs.push(join(projectRoot, `.${harnessId}`, "skills"));
    dirs.push(join(projectRoot, "skills"));
  }
  dirs.push(join(home, ".agents", "skills"));
  dirs.push(join(home, `.${harnessId}`, "skills"));
  if (harnessId === "agy" || harnessId === "gemini") {
    dirs.push(join(home, ".gemini", "skills"));
  }
  return dirs;
}

/** Generic Herdr harness adapter supporting any `--kind` in `HERDR_HARNESS_KINDS` (or custom kind). */
export class GenericHarnessAdapter implements HarnessAdapterContract {
  constructor(
    readonly id: string,
    private readonly probe: ProbeRunner = defaultProbeRunner,
    private readonly skillDirs?: readonly string[],
  ) {}

  async detect(): Promise<{ installed: boolean; version?: string }> {
    const r = await this.probe(this.id, ["--version"]);
    if (r.code !== 0) return { installed: false };
    const version = r.stdout.trim().split(/\r?\n/)[0]?.trim();
    return { installed: true, ...(version ? { version } : {}) };
  }

  async checkReady(): Promise<{ ready: boolean; reason?: string }> {
    const det = await this.detect();
    if (!det.installed) return { ready: false, reason: `${this.id} CLI not installed on PATH` };
    return { ready: true };
  }

  discoverSkills(projectRoot?: string): string[] {
    const dirs = this.skillDirs ?? defaultSkillSearchDirs(this.id, projectRoot);
    return scanSkillDirs(dirs);
  }

  async capabilities(projectRoot?: string): Promise<HarnessCapabilities> {
    const det = await this.detect();
    const installedSkills = this.discoverSkills(projectRoot);
    if (!det.installed) {
      return {
        id: this.id,
        installed: false,
        ready: false,
        reason: `${this.id} CLI not installed on PATH`,
        installedSkills,
        estimatedCapacity: "unknown",
      };
    }
    return {
      id: this.id,
      installed: true,
      version: det.version,
      ready: true,
      installedSkills,
      estimatedCapacity: "available",
    };
  }
}

export function createHarnessAdapter(
  id: string,
  probe: ProbeRunner = defaultProbeRunner,
  skillDirs?: readonly string[],
): HarnessAdapterContract {
  return new GenericHarnessAdapter(id, probe, skillDirs);
}

export interface RateLimitSignal {
  rateLimited: boolean;
  cooldownMs: number;
  reason: string;
  estimatedCapacity: "throttled" | "exhausted";
}

export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;

const RATE_LIMIT_PATTERNS = [
  /rate[-_\s]?limit/i,
  /usage[-_\s]?limit/i,
  /quota\s+exceeded/i,
  /too\s+many\s+requests/i,
  /\b429\b.*(?:limit|too many|quota|rate)/i,
  /you(?:'ve| have)\s+hit\s+your\s+limit/i,
  /exceeded\s+your\s+current\s+quota/i,
];

/**
 * Inspect untrusted harness output or error text for provider rate-limit / quota signals
 * and optional retry-after hints. Never fabricates usage percentages.
 */
export function detectRateLimitSignal(
  text: string,
  baseCooldownMs: number = DEFAULT_RATE_LIMIT_COOLDOWN_MS,
): RateLimitSignal | undefined {
  if (!text || !RATE_LIMIT_PATTERNS.some((re) => re.test(text))) {
    return undefined;
  }

  let cooldownMs = baseCooldownMs;
  const retrySec = /(?:retry[-_\s]?after|try\s+again\s+in|resets?\s+in)\s+(\d+)\s*(s|sec|seconds?|m|min|minutes?|h|hr|hours?)/i.exec(
    text,
  );
  if (retrySec) {
    const val = Number(retrySec[1]);
    const unit = retrySec[2]!.toLowerCase();
    if (unit.startsWith("h")) cooldownMs = val * 3_600_000;
    else if (unit.startsWith("m")) cooldownMs = val * 60_000;
    else cooldownMs = val * 1_000;
  }

  const exhausted = /usage[-_\s]?limit|quota\s+exceeded|hit\s+your\s+limit/i.test(text);
  return {
    rateLimited: true,
    cooldownMs: Math.max(1_000, cooldownMs),
    reason: exhausted ? "provider usage/quota limit reached" : "provider rate limit encountered",
    estimatedCapacity: exhausted ? "exhausted" : "throttled",
  };
}

/** Calculate exponential backoff cooldown when explicit retry-after duration is absent. */
export function computeBackoffCooldownMs(
  signalCooldownMs: number,
  consecutiveRateLimits: number,
  maxCooldownMs = 3_600_000,
): number {
  const factor = Math.pow(2, Math.max(0, consecutiveRateLimits));
  return Math.min(maxCooldownMs, signalCooldownMs * factor);
}
