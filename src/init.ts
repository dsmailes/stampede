// Project initialization and non-destructive instruction policy setup (Phase 6 — plan.md §4, §8, §12, §13).
// - Inspects target repository, detects installed harnesses (Claude Code, Codex) and native skills.
// - Never overwrites existing AGENTS.md or CLAUDE.md; proposes diffs by default and only appends
//   a delimited section when `apply: true` is explicitly passed.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  HERDR_HARNESS_KINDS,
  createHarnessAdapter,
  type HarnessCapabilities,
  type ProbeRunner,
} from "./adapters/harnesses.js";

export const SWARM_POLICY_MARKER_START = "<!-- stampede:swarm-policy:start -->";
export const SWARM_POLICY_MARKER_END = "<!-- stampede:swarm-policy:end -->";

export const DEFAULT_SWARM_POLICY_SECTION = `${SWARM_POLICY_MARKER_START}
## Stampede Multi-Harness Swarm Policy

When operating as a worker inside a Stampede-managed worktree:

1. Follow the existing repository architecture, coding conventions, and test commands.
2. Respect your assigned \`write_scope\` and task \`acceptance_criteria\` strictly.
3. Use relevant installed skills where compatible with your task.
4. Do **not** edit the coordinator state database, task assignments, or other worktrees.
5. Do **not** change shared agent policy files (\`AGENTS.md\`, \`CLAUDE.md\`) without an explicitly approved task.
6. Do **not** merge into mainline branches, force-push, switch branches, or delete branches outside your assignment.
7. Report blockers early and commit your changes cleanly on your assigned \`stampede/<task-id>\` branch before completing.
${SWARM_POLICY_MARKER_END}
`;

export const DEFAULT_CLAUDE_POINTER = "@AGENTS.md\n";

export interface FileProposal {
  file: string;
  action: "create" | "append" | "none";
  applied: boolean;
  reason: string;
  proposedAddition?: string;
}

export interface InitOptions {
  repo: string;
  /** Apply proposed file additions (default: false — preview/propose only). */
  apply?: boolean;
  /** Optional list of Herdr harness kinds to probe (defaults to all HERDR_HARNESS_KINDS). */
  harnessKinds?: readonly string[];
  /** Optional probe runner override for deterministic tests. */
  probeRunner?: ProbeRunner;
  /** Optional custom skill directories for deterministic tests. */
  skillDirs?: readonly string[];
}

export interface InitResult {
  repo: string;
  applied: boolean;
  harnesses: Record<string, HarnessCapabilities>;
  proposals: FileProposal[];
}

export async function initProject(opts: InitOptions): Promise<InitResult> {
  const apply = opts.apply === true;
  const kindsToProbe = opts.harnessKinds ?? HERDR_HARNESS_KINDS;
  const probed = await Promise.all(
    kindsToProbe.map((kind) =>
      createHarnessAdapter(kind, opts.probeRunner, opts.skillDirs).capabilities(opts.repo),
    ),
  );
  const harnesses: Record<string, HarnessCapabilities> = {};
  for (const cap of probed) {
    // Always include explicitly requested kinds, primary defaults (claude/codex), and any installed harness
    if (opts.harnessKinds || cap.installed || cap.id === "claude" || cap.id === "codex") {
      harnesses[cap.id] = cap;
    }
  }

  const proposals: FileProposal[] = [];

  // 1. Inspect AGENTS.md
  const agentsPath = join(opts.repo, "AGENTS.md");
  if (!existsSync(agentsPath)) {
    if (apply) {
      writeFileSync(agentsPath, `# Project Agent Instructions\n\n${DEFAULT_SWARM_POLICY_SECTION}`, "utf8");
    }
    proposals.push({
      file: "AGENTS.md",
      action: "create",
      applied: apply,
      reason: "AGENTS.md does not exist; create with Stampede swarm policy section",
      proposedAddition: DEFAULT_SWARM_POLICY_SECTION,
    });
  } else {
    const existing = readFileSync(agentsPath, "utf8");
    if (existing.includes(SWARM_POLICY_MARKER_START)) {
      proposals.push({
        file: "AGENTS.md",
        action: "none",
        applied: false,
        reason: "AGENTS.md already contains Stampede swarm policy section",
      });
    } else {
      const sep = existing.endsWith("\n") ? "\n" : "\n\n";
      if (apply) {
        writeFileSync(agentsPath, `${existing}${sep}${DEFAULT_SWARM_POLICY_SECTION}`, "utf8");
      }
      proposals.push({
        file: "AGENTS.md",
        action: "append",
        applied: apply,
        reason: "Append delimited Stampede swarm policy section to existing AGENTS.md without overwriting",
        proposedAddition: DEFAULT_SWARM_POLICY_SECTION,
      });
    }
  }

  // 2. Inspect CLAUDE.md
  const claudePath = join(opts.repo, "CLAUDE.md");
  if (!existsSync(claudePath)) {
    if (apply) {
      writeFileSync(claudePath, DEFAULT_CLAUDE_POINTER, "utf8");
    }
    proposals.push({
      file: "CLAUDE.md",
      action: "create",
      applied: apply,
      reason: "CLAUDE.md does not exist; create minimal @AGENTS.md pointer",
      proposedAddition: DEFAULT_CLAUDE_POINTER,
    });
  } else {
    const existing = readFileSync(claudePath, "utf8");
    if (existing.includes("AGENTS.md")) {
      proposals.push({
        file: "CLAUDE.md",
        action: "none",
        applied: false,
        reason: "CLAUDE.md already references AGENTS.md",
      });
    } else {
      const sep = existing.endsWith("\n") ? "\n" : "\n\n";
      if (apply) {
        writeFileSync(claudePath, `${existing}${sep}${DEFAULT_CLAUDE_POINTER}`, "utf8");
      }
      proposals.push({
        file: "CLAUDE.md",
        action: "append",
        applied: apply,
        reason: "Append @AGENTS.md pointer to existing CLAUDE.md without overwriting",
        proposedAddition: DEFAULT_CLAUDE_POINTER,
      });
    }
  }

  // 3. Inspect .gitignore for ephemeral local state fallback (.stampede-state/)
  const gitignorePath = join(opts.repo, ".gitignore");
  const ignoreEntry = ".stampede-state/\n";
  if (!existsSync(gitignorePath)) {
    if (apply) {
      writeFileSync(gitignorePath, ignoreEntry, "utf8");
    }
    proposals.push({
      file: ".gitignore",
      action: "create",
      applied: apply,
      reason: "Ensure ephemeral .stampede-state/ directory is ignored by git",
      proposedAddition: ignoreEntry,
    });
  } else {
    const existing = readFileSync(gitignorePath, "utf8");
    if (existing.includes(".stampede-state")) {
      proposals.push({
        file: ".gitignore",
        action: "none",
        applied: false,
        reason: ".gitignore already ignores .stampede-state/",
      });
    } else {
      const sep = existing.endsWith("\n") ? "" : "\n";
      if (apply) {
        writeFileSync(gitignorePath, `${existing}${sep}${ignoreEntry}`, "utf8");
      }
      proposals.push({
        file: ".gitignore",
        action: "append",
        applied: apply,
        reason: "Append .stampede-state/ to .gitignore",
        proposedAddition: ignoreEntry,
      });
    }
  }

  return {
    repo: opts.repo,
    applied: apply,
    harnesses,
    proposals,
  };
}
