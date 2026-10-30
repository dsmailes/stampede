// Stampede CLI entrypoint. Dispatches on HERDR_PLUGIN_ACTION_ID, falling back to argv[2].
//   plan   --request <text> --scope <glob,glob> [--repo <path>] [--harness <kind>] [--id <id>] [--dry-run] [--run]
//   run    <task-id> [--repo <path>] [--cleanup]
//   status [task-id]
// Trust: default requires human approval. --auto-approve-trust (or STAMPEDE_AUTO_APPROVE_TRUST=1)
// is an explicit opt-in intended ONLY for controlled fixture validation.
import { execFileSync } from "node:child_process";
import { HerdrAdapter } from "./adapters/herdr.js";
import { createGitAdapter } from "./adapters/git.js";
import { Store } from "./storage/store.js";
import { planTask, runTask, statusView } from "./coordinator.js";

export const VERSION = "0.1.0";

export function parseArgs(argv: string[]): { pos: string[]; opts: Record<string, string | true> } {
  const pos: string[] = [];
  const opts: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--") && !["dry-run", "run", "cleanup", "auto-approve-trust"].includes(key)) {
        opts[key] = next;
        i++;
      } else opts[key] = true;
    } else pos.push(a);
  }
  return { pos, opts };
}

function detectHarness(): string {
  for (const h of ["codex", "claude", "agy"]) {
    try {
      execFileSync("which", [h], { stdio: "ignore" });
      return h;
    } catch { /* next */ }
  }
  throw new Error("no supported harness (codex/claude/agy) found on PATH; pass --harness");
}

const str = (v: string | true | undefined): string | undefined => (typeof v === "string" ? v : undefined);

async function main(): Promise<number> {
  const action = process.env.HERDR_PLUGIN_ACTION_ID || process.argv[2] || "status";
  const { pos, opts } = parseArgs(process.argv.slice(3));
  const auto = opts["auto-approve-trust"] === true || process.env.STAMPEDE_AUTO_APPROVE_TRUST === "1";
  const repo = str(opts.repo) ?? process.env.STAMPEDE_REPO ?? process.cwd();
  const warn = (m: string) => console.error(`warning: ${m}`);
  const log = (o: unknown) => console.log(JSON.stringify(o, null, 2));

  switch (action) {
    case "plan": {
      const request = str(opts.request) ?? process.env.STAMPEDE_REQUEST;
      const scope = (str(opts.scope) ?? process.env.STAMPEDE_SCOPE ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (!request) throw new Error("plan requires --request (or STAMPEDE_REQUEST)");
      const harness = str(opts.harness) ?? detectHarness();
      const dry = opts["dry-run"] === true;
      const store = dry ? undefined : new Store();
      try {
        const c = planTask(store as Store, { request, writeScope: scope, id: str(opts.id), harness }, harness, dry);
        log({ dry_run: dry, contract: c });
        if (dry || opts.run !== true) return 0;
        const res = await runTask({ store: store!, herdr: new HerdrAdapter(), git: createGitAdapter() }, c.id, {
          repo, autoApproveTrust: auto, cleanupOnVerified: opts.cleanup === true, warn,
        });
        log(res);
        return res.status === "verified" ? 0 : 1;
      } finally {
        store?.close();
      }
    }
    case "run": {
      const id = pos[0];
      if (!id) throw new Error("run requires a task id");
      const store = new Store();
      try {
        const res = await runTask({ store, herdr: new HerdrAdapter(), git: createGitAdapter() }, id, {
          repo, autoApproveTrust: auto, cleanupOnVerified: opts.cleanup === true, warn,
        });
        log(res);
        return res.status === "verified" ? 0 : 1;
      } finally {
        store.close();
      }
    }
    case "status": {
      const store = new Store();
      try {
        log(statusView(store, pos[0]));
        return 0;
      } finally {
        store.close();
      }
    }
    default:
      console.error(`unknown action: ${action}`);
      return 2;
  }
}

main().then(
  (c) => { process.exitCode = c; },
  (e) => { console.error(`error: ${(e as Error).message}`); process.exitCode = 1; },
);
