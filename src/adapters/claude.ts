// Claude Code harness adapter (plan.md §9).
import {
  defaultProbeRunner,
  defaultSkillSearchDirs,
  scanSkillDirs,
  type HarnessAdapterContract,
  type HarnessCapabilities,
  type ProbeRunner,
} from "./harnesses.js";

export class ClaudeHarnessAdapter implements HarnessAdapterContract {
  readonly id = "claude";

  constructor(
    private readonly probe: ProbeRunner = defaultProbeRunner,
    private readonly skillDirs?: readonly string[],
  ) {}

  async detect(): Promise<{ installed: boolean; version?: string }> {
    const r = await this.probe("claude", ["--version"]);
    if (r.code !== 0) return { installed: false };
    const version = r.stdout.trim().split(/\r?\n/)[0]?.trim();
    return { installed: true, ...(version ? { version } : {}) };
  }

  async checkReady(): Promise<{ ready: boolean; reason?: string }> {
    const det = await this.detect();
    if (!det.installed) return { ready: false, reason: "claude CLI not installed on PATH" };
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
        reason: "claude CLI not installed on PATH",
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
