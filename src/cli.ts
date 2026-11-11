// Stampede CLI entrypoint. Dispatches on HERDR_PLUGIN_ACTION_ID, falling back to argv[2].
//   plan   (--request <text> --scope <glob,glob> [--depends-on <id,id>] | --spec <json-or-file>)
//          [--repo <path>] [--harness <kind>] [--id <id>] [--dry-run] [--run] [--concurrency <n>]
//   run    [task-id] [--all] [--repo <path>] [--concurrency <n>] [--stop-on-first-failure] [--cleanup]
//   status [task-id] [--text]
// Trust: default requires human approval. --auto-approve-trust (or STAMPEDE_AUTO_APPROVE_TRUST=1)
// is an explicit opt-in intended ONLY for controlled fixture validation.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { HerdrAdapter } from "./adapters/herdr.js";
import { createGitAdapter } from "./adapters/git.js";
import { HERDR_HARNESS_KINDS, normalizeHarnessKind } from "./adapters/harnesses.js";
import { Store } from "./storage/store.js";
import type { TaskContract } from "./storage/contract.js";
import {
  initProject,
  planTask,
  planTasks,
  runTask,
  runTasks,
  integrateTasks,
  reconcile,
  pauseCoordinator,
  resumeCoordinator,
  stopCoordinator,
  statusView,
  formatStatus,
  type PlanInput,
} from "./coordinator.js";
import { runStampedeConsole, installHerdrAppMod } from "./console.js";

export const VERSION = "0.6.0";

const BOOLEAN_FLAGS = new Set([
  "dry-run",
  "run",
  "cleanup",
  "auto-approve-trust",
  "all",
  "stop-on-first-failure",
  "text",
  "approve",
  "retry-failed",
  "force-fence",
  "apply",
]);

export function parseArgs(argv: string[]): { pos: string[]; opts: Record<string, string | true> } {
  const pos: string[] = [];
  const opts: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--") && !BOOLEAN_FLAGS.has(key)) {
        opts[key] = next;
        i++;
      } else opts[key] = true;
    } else pos.push(a);
  }
  return { pos, opts };
}

function detectHarness(): string {
  for (const h of HERDR_HARNESS_KINDS) {
    try {
      execFileSync("which", [h], { stdio: "ignore" });
      return h;
    } catch { /* next */ }
  }
  throw new Error(`no supported Herdr harness (${HERDR_HARNESS_KINDS.slice(0, 6).join("/")}/...) found on PATH; pass --harness`);
}

const str = (v: string | true | undefined): string | undefined => (typeof v === "string" ? v : undefined);

export function loadSpecInput(specRaw: string): (PlanInput | TaskContract)[] {
  const text = existsSync(specRaw) ? readFileSync(specRaw, "utf8") : specRaw;
  const parsed = JSON.parse(text) as unknown;
  const arr = Array.isArray(parsed) ? parsed : [parsed];
  return arr as (PlanInput | TaskContract)[];
}

async function main(): Promise<number> {
  const action = process.env.HERDR_PLUGIN_ACTION_ID || process.argv[2] || "status";
  const { pos, opts } = parseArgs(process.argv.slice(3));
  const auto = opts["auto-approve-trust"] === true || process.env.STAMPEDE_AUTO_APPROVE_TRUST === "1";
  const repo = str(opts.repo) ?? process.env.STAMPEDE_REPO ?? process.cwd();
  const concurrency = str(opts.concurrency) ? Number(str(opts.concurrency)) : undefined;
  const stopOnFirstFailure = opts["stop-on-first-failure"] === true;
  const warn = (m: string) => console.error(`warning: ${m}`);
  const log = (o: unknown) => console.log(JSON.stringify(o, null, 2));

  switch (action) {
    case "install": {
      const res = installHerdrAppMod({
        appHome: str(opts["app-home"]),
      });
      log(res);
      return 0;
    }
    case "open-stampede":
    case "start": {
      if (process.env.HERDR_PLUGIN_ACTION_ID === "open-stampede" || opts.pane === true) {
        const herdr = new HerdrAdapter();
        await herdr.openPluginPane({
          pluginId: "community.stampede",
          entrypoint: "stampede-console",
          placement: "tab",
          cwd: repo,
          focus: true,
        });
        log({ status: "opened", pane: "stampede-console" });
        return 0;
      }
      return await runStampedeConsole({
        repo,
        workspaceId: str(opts.workspace),
        initialRequest: str(opts.request),
      });
    }
    case "console": {
      return await runStampedeConsole({
        repo,
        workspaceId: str(opts.workspace),
        initialRequest: str(opts.request),
      });
    }
    case "login": {
      return await runStampedeConsole({
        repo,
        workspaceId: str(opts.workspace),
        loginOnly: true,
      });
    }
    case "init": {
      const res = await initProject({ repo, apply: opts.apply === true });
      log(res);
      return 0;
    }
    case "plan": {
      const specArg = str(opts.spec) ?? process.env.STAMPEDE_SPEC;
      const harnessOpt = str(opts.harness);
      const harness = harnessOpt?.trim() ? normalizeHarnessKind(harnessOpt) : detectHarness();
      const dry = opts["dry-run"] === true;
      const store = dry ? undefined : new Store();
      try {
        if (specArg) {
          const inputs = loadSpecInput(specArg);
          const contracts = planTasks(store, inputs, harness, dry);
          log({ dry_run: dry, contracts });
          if (dry || opts.run !== true) return 0;
          const res = await runTasks({ store: store!, herdr: new HerdrAdapter(), git: createGitAdapter() }, {
            repo, autoApproveTrust: auto, cleanupOnVerified: opts.cleanup === true, warn,
            maxConcurrency: concurrency, stopOnFirstFailure,
          });
          log(res);
          return res.status === "verified" ? 0 : 1;
        }
        const request = str(opts.request) ?? process.env.STAMPEDE_REQUEST;
        const scope = (str(opts.scope) ?? process.env.STAMPEDE_SCOPE ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        const dependsOn = (str(opts["depends-on"]) ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        if (!request) throw new Error("plan requires --request (or STAMPEDE_REQUEST) or --spec (or STAMPEDE_SPEC)");
        const c = planTask(store as Store, { request, writeScope: scope, dependsOn, id: str(opts.id), harness }, harness, dry);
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
      const store = new Store();
      try {
        if (id && opts.all !== true) {
          const res = await runTask({ store, herdr: new HerdrAdapter(), git: createGitAdapter() }, id, {
            repo, autoApproveTrust: auto, cleanupOnVerified: opts.cleanup === true, warn,
          });
          log(res);
          return res.status === "verified" ? 0 : 1;
        }
        const res = await runTasks({ store, herdr: new HerdrAdapter(), git: createGitAdapter() }, {
          repo, autoApproveTrust: auto, cleanupOnVerified: opts.cleanup === true, warn,
          maxConcurrency: concurrency, stopOnFirstFailure,
        });
        log(res);
        return res.status === "verified" ? 0 : 1;
      } finally {
        store.close();
      }
    }
    case "integrate": {
      const store = new Store();
      try {
        const allowCmds = (str(opts["allow-cmd"]) ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        const projectCmds = (str(opts["project-cmd"]) ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        const res = await integrateTasks(store, {
          repo,
          integrationBranch: str(opts.branch),
          baseline: str(opts.baseline),
          taskIds: pos.length ? pos : undefined,
          targetBranch: str(opts.target),
          approvalPolicy: opts.approve === true ? "approved" : "require_approval",
          stopOnFirstFailure,
          validationPolicy: {
            allowedCommands: allowCmds,
            projectCommands: projectCmds,
          },
        });
        log(res);
        return res.status === "integrated" || res.status === "empty" ? 0 : 1;
      } finally {
        store.close();
      }
    }
    case "pause": {
      const store = new Store();
      try {
        log(pauseCoordinator(store, str(opts.reason)));
        return 0;
      } finally {
        store.close();
      }
    }
    case "resume":
    case "reconcile": {
      const store = new Store();
      try {
        const deps = { store, herdr: new HerdrAdapter(), git: createGitAdapter() };
        const recOpts = {
          repo,
          maxAttempts: str(opts["max-attempts"]) ? Number(str(opts["max-attempts"])) : undefined,
          retryFailed: opts["retry-failed"] === true,
          forceFenceActive: opts["force-fence"] === true,
        };
        const recRes = action === "resume"
          ? await resumeCoordinator(deps, recOpts)
          : await reconcile(deps, recOpts);
        log(recRes);
        if (opts.run === true) {
          const runRes = await runTasks(deps, {
            repo, autoApproveTrust: auto, cleanupOnVerified: opts.cleanup === true, warn,
            maxConcurrency: concurrency, stopOnFirstFailure,
          });
          log(runRes);
          return runRes.status === "verified" ? 0 : 1;
        }
        return 0;
      } finally {
        store.close();
      }
    }
    case "stop": {
      const store = new Store();
      try {
        const res = await stopCoordinator({ store, herdr: new HerdrAdapter() }, str(opts.reason));
        log(res);
        return res.unfenceableWorkers.length === 0 ? 0 : 1;
      } finally {
        store.close();
      }
    }
    case "status": {
      const store = new Store();
      try {
        const view = statusView(store, pos[0]);
        if (opts.text === true) {
          console.log(formatStatus(view));
        } else {
          log(view);
        }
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

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(
    (c) => { process.exitCode = c; },
    (e) => { console.error(`error: ${(e as Error).message}`); process.exitCode = 1; },
  );
}
