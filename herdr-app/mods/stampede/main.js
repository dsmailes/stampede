// Stampede Mod for Herdr.app:
// - Dialog mode (Cmd+Shift+S / Start Stampede): Sign into harnesses, pick Leader & Worker pool, and start.
// - Live Dashboard mode (split pane beside Leader tab): Watches Leader for approved STAMPEDE_PLAN_<token>:,
//   automatically dispatches parallel workers (isolated git worktrees or same-checkout tabs), and shows live status.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar } from "gpui-base";
import {
  knownAgents,
  spaces,
  panes,
  agents,
  terminals,
  run,
  exec,
  hc,
  home,
  theme,
  props,
  closeOverlay,
  openOverlay,
  notify,
  shared,
  setShared,
} from "herdr";

const SETUP_KEY = "stampede.setup";
const RUN_KEY = "stampede.active_run";

function placeOfSpace(s, allPanes = panes()) {
  if (!s) return null;
  const tabIds = new Set((s.tabs ?? []).map((t) => t.id));
  return allPanes.find((p) => tabIds.has(p.tab) && p.cwd)?.cwd || s.folder || null;
}

async function gitExec(cwd, args, on) {
  const r = await exec("git", args, { cwd, on });
  return {
    ok: r.code === 0,
    out: (r.stdout ?? "").trim(),
    err: (r.stderr ?? r.stdout ?? "").trim(),
  };
}

async function detectRepo(folder, on) {
  if (!folder) return null;
  const top = await gitExec(folder, ["rev-parse", "--show-toplevel"], on);
  const common = await gitExec(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"], on);
  if (!top.ok || !common.ok) return null;
  const main = common.out.endsWith("/.git") ? common.out.slice(0, -5) : common.out;
  return { top: top.out, main, name: main.split("/").pop() };
}

function parseBalancedJson(slice) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < slice.length; i++) {
    const ch = slice[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") depth++;
    if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(slice.slice(0, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function smartJoinWrappedJson(fromBrace) {
  const lines = fromBrace
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\s│┃▏▕┆╎•*>]+/g, "").replace(/[\s│┃▏▕┆╎]+$/g, ""));
  let out = "";
  for (const part of lines) {
    if (!part) continue;
    if (!out) {
      out = part;
      continue;
    }
    const prev = out[out.length - 1];
    const next = part[0];
    const lastQuote = out.lastIndexOf('"');
    const afterQuote = lastQuote >= 0 ? out.slice(lastQuote + 1) : "";
    const inSpacedProse = afterQuote.includes(" ");
    const structural =
      prev === "{" ||
      prev === "[" ||
      prev === "," ||
      prev === ":" ||
      prev === '"' ||
      next === "}" ||
      next === "]" ||
      next === "," ||
      next === ":" ||
      next === '"';
    out += !structural && inSpacedProse ? ` ${part}` : part;
  }
  return out;
}

function extractPlanMarker(text, prefix) {
  if (!text || !prefix) return null;
  let searchFrom = text.length;
  while (searchFrom > 0) {
    const idx = text.lastIndexOf(prefix, searchFrom - 1);
    if (idx === -1) return null;
    searchFrom = idx;
    const after = text.slice(idx + prefix.length);
    const firstLine = after.split(/\r?\n/)[0] ?? "";
    if (/^\s*`<|^\s*<single-line/i.test(firstLine)) continue;
    const brace = after.indexOf("{");
    if (brace === -1) continue;
    const fromBrace = after.slice(brace);
    const direct = parseBalancedJson(fromBrace);
    if (direct) return direct;
    const smart = parseBalancedJson(smartJoinWrappedJson(fromBrace));
    if (smart) return smart;
  }
  return null;
}

function canonicalPlanId(plan) {
  if (typeof plan?.planId === "string" && plan.planId.trim()) {
    return plan.planId.trim();
  }
  const parts = (plan?.tasks || []).map((t) => {
    const id = (t.id || "").trim();
    const scope = (t.write_scope || []).slice().sort().join(",");
    const req = (t.request || t.description || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
    const harness = (t.preferred_harness || t.harness || "").trim();
    return `${id}:${scope}:${harness}:${req}`;
  });
  return parts.join("||");
}

function buildLeaderPrompt(leaderKey, workerKeys, marker, userGoal) {
  const wList = workerKeys.join(", ");
  const lines = [
    `You are the Stampede Leader (${leaderKey}) coordinating a parallel multi-harness coding stampede in Herdr.`,
    `Available parallel worker harnesses: ${wList}.`,
    ``,
    `Follow these steps:`,
    `1. Inspect the repository in read-only mode (do not edit files in this Leader tab).`,
    `2. Propose a parallel task breakdown where independent tasks have disjoint write_scope globs and assign each task a preferred_harness from [${wList}].`,
    `3. Ask the user to confirm or adjust the plan. Do NOT emit the handoff marker until the user explicitly approves.`,
    `4. Once the user approves, output the handoff marker on a single line at the very end of your reply (include an optional unique planId like "round-1"):`,
    `${marker} {"planId":"round-1","title":"Short summary","approvedByUser":true,"tasks":[{"id":"task-1","title":"Task 1","request":"Detailed instructions for worker 1","write_scope":["src/foo/**"],"preferred_harness":"${workerKeys[0] ?? leaderKey}"}]}`,
    ``,
    `5. Oversee dispatched workers via \`hc\` without waiting for the user to prompt you:`,
    `   - Stampede will automatically launch worker terminals named "<task-id> (<harness>)".`,
    `   - Run \`hc ls\` to identify their terminal IDs, then start a background watcher for each with \`hc wait <t>\`.`,
    `   - When a worker stops working, inspect its progress with \`hc read --lines 60 <t>\`.`,
    `   - If a worker is blocked or asking for user input/approval, report it to the user immediately.`,
    `   - If a worker has a dependency on another worker's deliverable, clearly explain that it is paused waiting on that handoff.`,
    `   - If a worker finished, verify its tickets, git commits, or diffs, and report the completion evidence.`,
    ``,
    `6. You can coordinate multiple rounds of tasks in this same Leader session. Whenever a round finishes or new work is ready, simply propose the next batch of tasks, get user confirmation, and emit another handoff marker (\`${marker} {"planId":"round-2", ...}\`). Stampede will automatically detect the new plan and dispatch the next round of parallel workers.`,
  ];
  if (userGoal && userGoal.trim()) {
    lines.push(``, `User's initial goal: ${userGoal.trim()}`);
  }
  return lines.join("\n");
}

function buildWorkerPrompt(task, baseBranch, sameCheckout) {
  const scope = (task.write_scope ?? ["**"]).join(", ");
  if (sameCheckout) {
    return [
      `You are a Stampede Worker executing task "${task.id}" (${task.title || task.id}).`,
      `Rules:`,
      `- Edit ONLY files matching your write_scope: ${scope}`,
      `- Do not touch files owned by other parallel workers.`,
      `- Do not commit, push, or switch branches: other workers share this checkout, so the owner commits at the end.`,
      ``,
      `Task instructions:`,
      task.request,
    ].join("\n");
  }
  return [
    `You are a Stampede Worker executing task "${task.id}" (${task.title || task.id}) in an isolated Git worktree on branch stampede/${task.id} (base: ${baseBranch}).`,
    `Rules:`,
    `- Edit ONLY files matching your write_scope: ${scope}`,
    `- Do not switch branches, push, or touch other worktrees.`,
    `- When finished, run git add and git commit on this branch with a clear commit message, then summarize your changes.`,
    ``,
    `Task instructions:`,
    task.request,
  ].join("\n");
}

function argvForTask(agentObj) {
  const base = Array.isArray(agentObj?.run) && agentObj.run.length
    ? [...agentObj.run]
    : [agentObj?.key === "antigravity" ? "agy" : (agentObj?.key || "claude")];
  if (base[0] === "antigravity") base[0] = "agy";
  const bin = (base[0] || "").split("/").pop();
  if (
    (bin === "agy" || agentObj?.key === "antigravity" || bin === "gemini" || agentObj?.key === "gemini") &&
    !base.includes("-i") &&
    !base.includes("--prompt-interactive")
  ) {
    base.push("-i");
  }
  return base;
}

export default class StampedeMod extends View {
  init(_props, cx) {
    this.agents = [];
    this.loadingAgents = true;
    this.repo = null;
    this.error = "";
    this.statusMsg = "";
    this.busy = false;
    this.dispatching = false;
    this.handle = cx.focus_handle();

    const saved = shared(SETUP_KEY) ?? {};
    this.leader = typeof saved.leader === "string" ? saved.leader : "claude";
    this.workers = Array.isArray(saved.workers) && saved.workers.length ? [...saved.workers] : ["claude", "codex"];
    this.isolation = saved.isolation === "tabs" ? "tabs" : "worktrees";

    this.goalText = "";
    this.goalInput = InputState.new({
      placeholder: "Optional: describe what to build/fix (or leave blank to chat in the Leader tab)…",
    });
    this.goalInput.on("change", (_e, cx) => {
      this.goalText = this.goalInput.value();
      cx.notify();
    });
    this.goalInput.on("submit", (_e, cx) => this.startStampede(cx));

    cx.spawn(async (cx) => {
      await this.refreshContext(cx);
      this.pollActiveRun(cx);
    });

    cx.timer.every(2500, (cx) => {
      this.pollActiveRun(cx);
    });
  }

  async refreshContext(cx) {
    const activeSpace = spaces().find((s) => s.active) ?? spaces()[0];
    const machine = activeSpace?.machine ?? null;
    const folder = placeOfSpace(activeSpace);
    try {
      const list = await knownAgents({ on: machine });
      this.agents = list;
      const installedKeys = list.filter((a) => a.installed).map((a) => a.key);
      if (installedKeys.length > 0) {
        if (!installedKeys.includes(this.leader)) {
          this.leader = installedKeys[0];
        }
        const validWorkers = this.workers.filter((w) => installedKeys.includes(w));
        this.workers = validWorkers.length > 0 ? validWorkers : installedKeys.slice(0, Math.min(2, installedKeys.length));
        this.saveSetup();
      }
    } catch (e) {
      this.error = `Could not inspect agents: ${String(e)}`;
    }
    this.loadingAgents = false;
    if (folder) {
      this.repo = await detectRepo(folder, machine).catch(() => null);
    }
    cx.notify();
  }

  saveSetup() {
    setShared(SETUP_KEY, { leader: this.leader, workers: this.workers, isolation: this.isolation });
  }

  selectLeader(key, cx) {
    this.leader = key;
    this.saveSetup();
    cx.notify();
  }

  toggleWorker(key, cx) {
    if (this.workers.includes(key)) {
      if (this.workers.length > 1) {
        this.workers = this.workers.filter((k) => k !== key);
      }
    } else {
      this.workers = [...this.workers, key];
    }
    this.saveSetup();
    cx.notify();
  }

  toggleIsolation(mode, cx) {
    this.isolation = mode;
    this.saveSetup();
    cx.notify();
  }

  signInHarness(agent, cx) {
    const activeSpace = spaces().find((s) => s.active) ?? spaces()[0];
    if (props()?.overlay) closeOverlay(props().overlay);
    run("tab.new", {
      name: `Sign in: ${agent.name}`,
      space: activeSpace?.id,
      argv: agent.run,
    });
    notify({
      title: `Opened ${agent.name}`,
      body: `Complete sign-in or folder trust in the "${agent.name}" tab.`,
      level: "info",
    });
    cx.notify();
  }

  startStampede(cx) {
    if (this.busy) return;
    const activeSpace = spaces().find((s) => s.active) ?? spaces()[0];
    const leaderAgent = this.agents.find((a) => a.key === this.leader) ?? {
      key: this.leader,
      name: this.leader,
      run: [this.leader],
    };
    const token = Math.random().toString(16).slice(2, 10);
    const marker = `STAMPEDE_PLAN_${token}:`;
    const prompt = buildLeaderPrompt(this.leader, this.workers, marker, this.goalText);

    const folder = this.repo?.main || placeOfSpace(activeSpace) || home();
    const activeRun = {
      id: token,
      marker,
      repo: this.repo?.main ?? folder,
      repoName: this.repo?.name ?? folder.split("/").pop() ?? "repo",
      spaceId: activeSpace?.id ?? null,
      machine: activeSpace?.machine ?? null,
      leader: this.leader,
      workers: [...this.workers],
      isolation: this.isolation,
      phase: "planning",
      leaderTabName: `Leader (${leaderAgent.name})`,
      dispatched: false,
      dispatchedPlanIds: [],
      lastPlanSignature: null,
      round: 0,
      tasks: [],
      history: [],
      startedAt: Date.now(),
    };
    setShared(RUN_KEY, activeRun);

    run("tab.new", {
      name: activeRun.leaderTabName,
      space: activeSpace?.id,
      folder,
      argv: argvForTask(leaderAgent),
      task: prompt,
    });

    // Open the live Stampede dashboard split beside the Leader tab BEFORE closing the dialog overlay!
    run("pane.split", {
      direction: "right",
      mod: "stampede",
      props: { mode: "dashboard" },
    });

    if (props()?.overlay) closeOverlay(props().overlay);

    notify({
      title: `Stampede Leader (${leaderAgent.name}) Started`,
      body: "Approve the plan in the Leader tab; the Stampede pane on the right will launch workers automatically.",
      level: "info",
    });
    cx.notify();
  }

  pollActiveRun(cx) {
    const activeRun = shared(RUN_KEY);
    if (!activeRun || this.dispatching) return;

    // Guard: never dispatch a new round while any worker from the current round is still actively working
    const hasRunningWorkers = (activeRun.tasks ?? []).some((task) => {
      const live = this.findWorkerLiveStatus(activeRun, task);
      return live?.status === "working";
    });

    const space = spaces().find((s) => s.id === activeRun.spaceId) ?? spaces().find((s) => s.active);
    const leaderTab = space?.tabs?.find((t) => t.name === activeRun.leaderTabName);
    const leaderPane = leaderTab && panes().find((p) => p.tab === leaderTab.id && p.terminal);
    const termAddr = leaderPane?.terminal;

    if (termAddr && !hasRunningWorkers) {
      cx.spawn(async (cx) => {
        if (this.dispatching) return;
        try {
          const res = await hc(["read", "--lines", "300", termAddr]);
          if (res.code !== 0 || !res.stdout) return;
          const parsed = extractPlanMarker(res.stdout, activeRun.marker);
          if (!parsed || parsed.approvedByUser !== true || !Array.isArray(parsed.tasks) || parsed.tasks.length === 0) {
            return;
          }
          const planId = canonicalPlanId(parsed);
          const dispatchedIds = Array.isArray(activeRun.dispatchedPlanIds)
            ? activeRun.dispatchedPlanIds
            : [];
          if (dispatchedIds.includes(planId)) {
            return;
          }
          // Also check current tasks canonical ID in case dispatchedPlanIds was not yet populated
          if (activeRun.dispatched && canonicalPlanId(activeRun) === planId) {
            return;
          }
          await this.dispatchWorkers(activeRun, parsed, planId, cx);
        } catch {}
      });
    }

    if (activeRun.phase === "running" && activeRun.tasks?.length) {
      cx.notify();
    }
  }

  async dispatchWorkers(activeRun, plan, planId, cx) {
    const current = shared(RUN_KEY);
    if (!current || current.id !== activeRun.id || this.dispatching) return;

    const dispatchedIds = Array.isArray(current.dispatchedPlanIds)
      ? current.dispatchedPlanIds
      : [];
    if (dispatchedIds.includes(planId)) {
      return;
    }
    if (current.dispatched && canonicalPlanId(current) === planId) {
      return;
    }

    // Double check: refuse if workers from current round are actively working
    const hasRunningWorkers = (current.tasks ?? []).some((task) => {
      const live = this.findWorkerLiveStatus(current, task);
      return live?.status === "working";
    });
    if (hasRunningWorkers) {
      return;
    }

    this.dispatching = true;

    const wantsSameCheckout =
      current.isolation === "tabs" ||
      plan.tasks.some((t) => /in this same checkout|do not commit/i.test(String(t.request ?? "")));

    const round = (current.round || 0) + 1;
    const previousTasks = current.tasks ?? [];
    const allHistoricalIds = new Set([
      ...(current.history ?? []).flatMap((h) => (h.tasks ?? []).map((t) => t.id)),
      ...previousTasks.map((t) => t.id),
    ]);

    const updated = {
      ...current,
      dispatched: true,
      dispatchedPlanIds: [...dispatchedIds, planId],
      lastPlanSignature: planId,
      round,
      phase: "running",
      sameCheckout: wantsSameCheckout,
      title: plan.title || (round > 1 ? `Stampede Plan (Round ${round})` : "Stampede Plan"),
      history: [
        ...(current.history ?? []),
        ...(previousTasks.length ? [{ round: current.round || 1, title: current.title, tasks: previousTasks }] : []),
      ],
      tasks: plan.tasks.map((t, idx) => {
        const rawId = (t.id || `task-${idx + 1}`).replace(/[^A-Za-z0-9._-]+/g, "-");
        let id = rawId;
        let suffix = 2;
        while (allHistoricalIds.has(id)) {
          id = `${rawId}-r${suffix}`;
          suffix++;
        }
        allHistoricalIds.add(id);

        const harness = t.preferred_harness || t.harness || current.workers[idx % current.workers.length] || current.leader;
        return {
          id,
          title: t.title || id,
          request: t.request || t.description || "",
          write_scope: Array.isArray(t.write_scope) ? t.write_scope : ["**"],
          preferred_harness: harness,
          tabName: `${id} (${harness})`,
          branch: `stampede/${id}`,
        };
      }),
    };
    setShared(RUN_KEY, updated);
    cx.notify();

    try {
      const userHome = home();
      const baseRes = await gitExec(updated.repo, ["rev-parse", "--abbrev-ref", "HEAD"], updated.machine);
      const baseBranch = baseRes.ok && baseRes.out ? baseRes.out : "HEAD";

      for (const task of updated.tasks) {
        const agentObj = this.agents.find((a) => a.key === task.preferred_harness) ?? {
          key: task.preferred_harness,
          name: task.preferred_harness,
          run: [task.preferred_harness],
        };
        const workerPrompt = buildWorkerPrompt(task, baseBranch, wantsSameCheckout);

        if (wantsSameCheckout) {
          const res = run("tab.new", {
            name: task.tabName,
            space: updated.spaceId,
            folder: updated.repo,
            argv: argvForTask(agentObj),
            task: workerPrompt,
          });
          task.tabId = res?.tab ?? null;
          task.terminal = res?.terminal ?? null;
          task.spaceId = res?.space ?? updated.spaceId ?? null;
        } else {
          const slug = task.branch.replace(/[^A-Za-z0-9._-]+/g, "-");
          const wtPath = `${userHome}/.herdr/worktrees/${updated.repoName}/${slug}`;
          const exists = (await gitExec(updated.repo, ["show-ref", "--verify", "--quiet", `refs/heads/${task.branch}`], updated.machine)).ok;
          const addArgs = exists
            ? ["worktree", "add", wtPath, task.branch]
            : ["worktree", "add", "-b", task.branch, wtPath, baseBranch];
          await gitExec(updated.repo, addArgs, updated.machine);

          const res = run("space.new", {
            folder: wtPath,
            machine: updated.machine,
            tab: task.tabName,
            argv: argvForTask(agentObj),
            task: workerPrompt,
          });
          task.tabId = res?.tab ?? null;
          task.terminal = res?.terminal ?? null;
          task.spaceId = res?.space ?? null;
        }
      }
      setShared(RUN_KEY, updated);

      notify({
        title: round > 1 ? `Stampede Dispatched (Round ${round}: ${updated.tasks.length} workers)` : `Stampede Dispatched (${updated.tasks.length} workers)`,
        body: wantsSameCheckout
          ? `Launched ${updated.tasks.length} parallel worker tabs in ${updated.repoName}.`
          : `Launched ${updated.tasks.length} isolated worktree spaces in parallel.`,
        level: "success",
      });
    } finally {
      this.dispatching = false;
      cx.notify();
    }
  }

  async integrateBranches(cx) {
    const activeRun = shared(RUN_KEY);
    if (!activeRun || !activeRun.tasks?.length || this.busy) return;
    this.busy = true;
    this.statusMsg = "Integrating verified worker branches onto stampede/integration…";
    cx.notify();

    try {
      const repo = activeRun.repo;
      const on = activeRun.machine;
      const userHome = home();
      const intPath = `${userHome}/.herdr/worktrees/${activeRun.repoName}/stampede-integration`;
      const intBranch = "stampede/integration";

      const exists = (await gitExec(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${intBranch}`], on)).ok;
      const addArgs = exists
        ? ["worktree", "add", "--force", intPath, intBranch]
        : ["worktree", "add", "--force", "-b", intBranch, intPath, "HEAD"];
      await gitExec(repo, addArgs, on);

      let mergedCount = 0;
      for (const task of activeRun.tasks) {
        const merge = await gitExec(intPath, ["merge", "--no-ff", "-m", `feat(stampede): integrate ${task.id}`, task.branch], on);
        if (merge.ok) mergedCount++;
      }

      this.statusMsg = `✓ Integrated ${mergedCount}/${activeRun.tasks.length} worker branch(es) onto ${intBranch}.`;
      setShared(RUN_KEY, { ...activeRun, phase: "integrated" });
      notify({
        title: "Stampede Integration Complete",
        body: this.statusMsg,
        level: "success",
      });
    } catch (e) {
      this.error = `Integration failed: ${String(e)}`;
    }
    this.busy = false;
    cx.notify();
  }

  findWorkerLiveStatus(activeRun, task) {
    if (!task) return { spaceId: null, tabId: null, terminal: null, status: "unknown" };

    const allSpaces = spaces();
    const allPanes = panes();
    const allTerms = typeof terminals === "function" ? terminals() : [];
    const allAgents = typeof agents === "function" ? agents() : [];

    function inspectTerminal(termAddr) {
      if (!termAddr) return { live: false, status: "gone" };
      const ct = allTerms.find((x) => x.address === termAddr || x.id === termAddr);
      if (ct) {
        if (ct.state === "finished" || ct.state === "dead" || ct.state === "killed") {
          return { live: false, status: "gone" };
        }
        const s = ct.status;
        if (s === "working" || s === "blocked" || s === "done" || s === "idle") {
          return { live: true, status: s };
        }
        return { live: true, status: "idle" };
      }
      if (allTerms.length > 0) {
        return { live: false, status: "gone" };
      }
      const p = allPanes.find((x) => x.terminal === termAddr);
      if (p) {
        const s = p.status;
        if (s === "working" || s === "blocked" || s === "done" || s === "idle") {
          return { live: true, status: s };
        }
        return { live: true, status: "idle" };
      }
      return { live: false, status: "gone" };
    }

    function resolveLiveStatus(termStatus, paneStatus, tabStatus, agentStatus) {
      if (termStatus === "blocked" || paneStatus === "blocked" || tabStatus === "blocked" || agentStatus === "blocked") {
        return "blocked";
      }
      if (termStatus === "working" || paneStatus === "working" || tabStatus === "working" || agentStatus === "working") {
        return "working";
      }
      if (termStatus === "done" || paneStatus === "done" || tabStatus === "done" || agentStatus === "done") {
        return "done";
      }
      if (termStatus === "idle" || paneStatus === "idle" || tabStatus === "idle" || agentStatus === "idle") {
        return "idle";
      }
      return "idle";
    }

    function locate(tabId, termAddr) {
      let spaceId = null;
      let matchedTabId = tabId || null;
      let matchedTerm = termAddr || null;
      let tabStatus = null;
      let paneStatus = null;

      if (tabId) {
        for (const s of allSpaces) {
          const tb = (s.tabs ?? []).find((t) => t.id === tabId);
          if (tb) {
            spaceId = s.id;
            matchedTabId = tb.id;
            tabStatus = tb.status;
            const p = allPanes.find((x) => x.tab === tb.id && x.terminal);
            if (p) {
              if (!matchedTerm) matchedTerm = p.terminal;
              paneStatus = p.status;
            }
            break;
          }
        }
      }

      if (!spaceId && termAddr) {
        const p = allPanes.find((x) => x.terminal === termAddr);
        if (p) {
          paneStatus = p.status;
          matchedTabId = p.tab;
          for (const s of allSpaces) {
            const tb = (s.tabs ?? []).find((t) => t.id === p.tab);
            if (tb) {
              spaceId = s.id;
              tabStatus = tb.status;
              break;
            }
          }
        }
      }

      const ag = matchedTerm ? allAgents.find((a) => a.address === matchedTerm) : null;
      return { spaceId, tabId: matchedTabId, terminal: matchedTerm, tabStatus, paneStatus, agentStatus: ag?.status ?? null };
    }

    // 1. Look up by task.terminal first
    if (typeof task.terminal === "string" && task.terminal.trim()) {
      const termAddr = task.terminal.trim();
      const termState = inspectTerminal(termAddr);
      const loc = locate(task.tabId, termAddr);
      if (!termState.live) {
        return { spaceId: loc.spaceId, tabId: loc.tabId, terminal: termAddr, status: "gone" };
      }
      const status = resolveLiveStatus(termState.status, loc.paneStatus, loc.tabStatus, loc.agentStatus);
      return { spaceId: loc.spaceId, tabId: loc.tabId, terminal: termAddr, status };
    }

    // 2. Look up by task.tabId
    if (typeof task.tabId === "string" && task.tabId.trim()) {
      const loc = locate(task.tabId.trim(), null);
      if (!loc.spaceId) {
        return { spaceId: null, tabId: task.tabId, terminal: null, status: "gone" };
      }
      if (loc.terminal) {
        const termState = inspectTerminal(loc.terminal);
        if (!termState.live) {
          return { spaceId: loc.spaceId, tabId: loc.tabId, terminal: loc.terminal, status: "gone" };
        }
        const status = resolveLiveStatus(termState.status, loc.paneStatus, loc.tabStatus, loc.agentStatus);
        return { spaceId: loc.spaceId, tabId: loc.tabId, terminal: loc.terminal, status };
      }
      return { spaceId: loc.spaceId, tabId: loc.tabId, terminal: null, status: "gone" };
    }

    // 3. Fallback: Name matching for runs saved before this change
    // Prefer a live terminal over an ended one
    const candidates = [];
    const baseId = (task.id || "").replace(/-r\d+$/, "");

    for (const s of allSpaces) {
      for (const tb of s.tabs ?? []) {
        const nameMatches =
          tb.name === task.tabName ||
          tb.name.startsWith(`${task.id} (`) ||
          (baseId && (tb.name === `${baseId} (${task.preferred_harness})` || tb.name.startsWith(`${baseId} (`)));

        if (nameMatches) {
          const p = allPanes.find((x) => x.tab === tb.id && x.terminal);
          const termAddr = p?.terminal ?? null;
          const termState = inspectTerminal(termAddr);
          const ag = termAddr ? allAgents.find((a) => a.address === termAddr) : null;
          const status = termState.live
            ? resolveLiveStatus(termState.status, p?.status, tb.status, ag?.status)
            : "gone";
          candidates.push({
            spaceId: s.id,
            tabId: tb.id,
            terminal: termAddr,
            live: termState.live,
            status,
          });
        }
      }
    }

    if (candidates.length > 0) {
      const liveCand = candidates.find((c) => c.live);
      if (liveCand) {
        return { spaceId: liveCand.spaceId, tabId: liveCand.tabId, terminal: liveCand.terminal, status: liveCand.status };
      }
      const lastCand = candidates[candidates.length - 1];
      return { spaceId: lastCand.spaceId, tabId: lastCand.tabId, terminal: lastCand.terminal, status: "gone" };
    }

    return { spaceId: null, tabId: null, terminal: null, status: "gone" };
  }

  renderDashboard(t, activeRun) {
    const isPlanning = activeRun.phase === "planning" && !activeRun.dispatched;
    return v_flex()
      .id("stampede-dashboard")
      .size_full()
      .p(14)
      .gap(10)
      .bg(t.surface)
      .text_size(12.5)
      .child(
        h_flex()
          .justify_between()
          .items_center()
          .child(
            v_flex()
              .gap(2)
              .child(div().text_size(14.5).font_semibold().text_color(t.foreground).child("Stampede Live Coordinator"))
              .child(div().text_size(11).text_color(t.muted).child(`${activeRun.repoName} · Leader: ${activeRun.leader} · Workers: ${activeRun.workers.join(", ")}`)),
          )
          .child(
            div()
              .id("stampede-reconfigure")
              .px(8)
              .py(4)
              .rounded(6)
              .bg(t.raised)
              .text_size(11)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => openOverlay({ mod: "stampede", kind: "dialog", width: 660, height: 580, props: { mode: "setup" } }))
              .child("Configure…"),
          ),
      )
      .when(isPlanning, (el) =>
        el.child(
          v_flex()
            .p(12)
            .gap(8)
            .rounded(8)
            .bg(t.raised)
            .border(1)
            .border_color(t.accent)
            .child(
              h_flex()
                .gap(8)
                .items_center()
                .child(svg("mods/workspace-chrome/spinner.svg").size(13).text_color(t.working).spin(900))
                .child(div().font_semibold().text_color(t.foreground).child(`Step 1: Planning with ${activeRun.leaderTabName}`)),
            )
            .child(
              div()
                .text_size(11.5)
                .text_color(t.muted)
                .child(`Discuss your task in the "${activeRun.leaderTabName}" pane and reply to approve the plan. As soon as ${activeRun.leader} outputs ${activeRun.marker}, Stampede will automatically launch the parallel workers.`),
            ),
        ),
      )
      .when(!isPlanning, (el) =>
        el
          .child(
            v_flex()
              .p(10)
              .gap(4)
              .rounded(8)
              .bg(t.raised)
              .child(div().font_semibold().text_color(t.foreground).child(activeRun.title || "Approved Stampede Plan"))
              .child(
                div()
                  .text_size(11)
                  .text_color(t.muted)
                  .child(
                    activeRun.sameCheckout
                      ? `${activeRun.tasks.length} parallel worker tabs running in ${activeRun.repoName} (disjoint write_scope)`
                      : `${activeRun.tasks.length} parallel worker spaces running in isolated Git worktrees`,
                  ),
              ),
          )
          .child(
            div()
              .relative()
              .flex_1()
              .min_h(0)
              .child(
                v_flex()
                  .id("stampede-task-list")
                  .size_full()
                  .gap(8)
                  .overflow_y_scroll()
                  .children(
                    (activeRun.tasks ?? []).map((task) => {
                      const live = this.findWorkerLiveStatus(activeRun, task);
                      const st = live?.status ?? "unknown";
                      const badgeColor =
                        st === "working"
                          ? t.working
                          : st === "blocked"
                            ? t.blocked
                            : st === "done"
                              ? t.done
                              : t.muted;
                      return v_flex()
                        .id(`task-card-${task.id}`)
                        .p(10)
                        .gap(5)
                        .rounded(8)
                        .bg(t.background)
                        .border(1)
                        .border_color(st === "blocked" ? t.blocked : t.border)
                        .cursor_pointer()
                        .hover((s) => s.bg(t.hover))
                        .on_click(() => {
                          if (live?.spaceId) run("space.select", { id: live.spaceId });
                          if (live?.tabId) run("tab.select", { id: live.tabId });
                        })
                        .child(
                          h_flex()
                            .justify_between()
                            .items_center()
                            .child(
                              h_flex()
                                .gap(7)
                                .items_center()
                                .when(st === "working", (d) => d.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)))
                                .when(st !== "working", (d) => d.child(div().size(8).rounded(4).bg(badgeColor)))
                                .child(div().font_semibold().text_color(t.foreground).child(`${task.id} · ${task.preferred_harness}`)),
                            )
                            .child(
                              h_flex()
                                .gap(6)
                                .items_center()
                                .when(Boolean(live?.terminal), (d) =>
                                  d.child(
                                    div()
                                      .text_size(10.5)
                                      .text_color(t.muted)
                                      .bg(t.raised)
                                      .px(5)
                                      .py(1)
                                      .rounded(4)
                                      .child(live.terminal),
                                  ),
                                )
                                .child(div().text_size(11).text_color(badgeColor).child(st)),
                            ),
                        )
                        .child(div().text_size(12).text_color(t.foreground).truncate().child(task.title))
                        .child(div().text_size(10.5).text_color(t.dim).truncate().child(`scope: ${(task.write_scope ?? []).join(", ")}`));
                    }),
                  ),
              )
              .child(Scrollbar.vertical("stampede-task-list").absolute().inset_0()),
          )
          .when(!activeRun.sameCheckout, (d) =>
            d.child(
              div()
                .id("stampede-dash-integrate")
                .py(7)
                .px(12)
                .rounded(7)
                .bg(t.accent)
                .text_size(12)
                .font_semibold()
                .text_color(t.accent_foreground)
                .cursor_pointer()
                .on_click((_e, cx) => this.integrateBranches(cx))
                .child("Integrate Verified Branches onto stampede/integration"),
            ),
          ),
      )
      .when(Boolean(this.statusMsg), (el) => el.child(div().text_size(11.5).text_color(t.done).child(this.statusMsg)))
      .when(Boolean(this.error), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(this.error)));
  }

  renderAgentRow(t, a) {
    const isLeader = this.leader === a.key;
    const isWorker = this.workers.includes(a.key);
    const iconEl = a.icon
      ? a.tint
        ? svg(a.icon).size(15).text_color(t.foreground)
        : image(a.icon).size(15)
      : div().w(15).child("•");

    return h_flex()
      .id(`ag-${a.key}`)
      .h(36)
      .px(10)
      .gap(10)
      .rounded(7)
      .items_center()
      .bg(t.surface)
      .border(1)
      .border_color(isLeader || isWorker ? t.accent : t.border)
      .child(iconEl)
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .child(div().text_size(12.8).text_color(a.installed ? t.foreground : t.dim).truncate().child(a.name))
          .child(div().text_size(10.5).text_color(t.dim).child(a.installed ? `${a.key} · installed` : `${a.key} · not found`)),
      )
      .when(a.installed, (el) =>
        el
          .child(
            div()
              .id(`signin-${a.key}`)
              .px(8)
              .py(3)
              .rounded(5)
              .bg(t.raised)
              .text_size(11)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.signInHarness(a, cx))
              .child("Sign in / Open"),
          )
          .child(
            div()
              .id(`lead-${a.key}`)
              .px(8)
              .py(3)
              .rounded(5)
              .bg(isLeader ? t.accent : t.raised)
              .text_size(11)
              .font_semibold()
              .text_color(isLeader ? t.accent_foreground : t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(isLeader ? t.accent : t.hover))
              .on_click((_e, cx) => this.selectLeader(a.key, cx))
              .child(isLeader ? "★ Leader" : "Leader"),
          )
          .child(
            div()
              .id(`work-${a.key}`)
              .px(8)
              .py(3)
              .rounded(5)
              .bg(isWorker ? t.solid : t.raised)
              .text_size(11)
              .font_semibold()
              .text_color(isWorker ? t.solid_foreground : t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(isWorker ? t.solid : t.hover))
              .on_click((_e, cx) => this.toggleWorker(a.key, cx))
              .child(isWorker ? "✓ Worker" : "+ Worker"),
          ),
      );
  }

  render() {
    const t = theme();
    const activeRun = shared(RUN_KEY);
    if (props()?.mode === "dashboard" && activeRun) {
      return this.renderDashboard(t, activeRun);
    }

    const installed = this.agents.filter((a) => a.installed);
    const uninstalled = this.agents.filter((a) => !a.installed).slice(0, 4);
    const shownAgents = [...installed, ...uninstalled];

    return v_flex()
      .id("stampede-root")
      .track_focus(this.handle)
      .on_key_down((e) => {
        if (e.key === "escape" && props()?.overlay) closeOverlay(props().overlay);
      })
      .size_full()
      .p(18)
      .gap(12)
      .bg(t.popover)
      .text_size(13)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            v_flex()
              .gap(2)
              .child(div().text_size(16).font_semibold().text_color(t.foreground).child("Stampede — Multi-Harness Coordinator"))
              .child(
                div()
                  .text_size(11.5)
                  .text_color(t.muted)
                  .child(
                    this.repo
                      ? `Repository: ${this.repo.name} (${this.repo.main})`
                      : "Sign into your harnesses, pick a Leader & Worker pool, and start a coordinated stampede.",
                  ),
              ),
          )
          .when(Boolean(props()?.overlay), (el) =>
            el.child(
              div()
                .id("stampede-close")
                .px(8)
                .py(4)
                .rounded(5)
                .text_size(11)
                .text_color(t.dim)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click(() => closeOverlay(props().overlay))
                .child("Esc"),
            ),
          ),
      )
      .child(
        h_flex()
          .px(10)
          .py(7)
          .rounded(7)
          .bg(t.raised)
          .justify_between()
          .items_center()
          .child(
            div()
              .text_size(12)
              .text_color(t.foreground)
              .child(`Leader: ${this.leader}   ·   Parallel Workers: ${this.workers.join(", ")}`),
          )
          .child(
            h_flex()
              .gap(6)
              .child(
                div()
                  .id("iso-wt")
                  .px(7)
                  .py(2)
                  .rounded(5)
                  .bg(this.isolation === "worktrees" ? t.accent : t.surface)
                  .text_size(10.5)
                  .text_color(this.isolation === "worktrees" ? t.accent_foreground : t.muted)
                  .cursor_pointer()
                  .on_click((_e, cx) => this.toggleIsolation("worktrees", cx))
                  .child("Worktrees"),
              )
              .child(
                div()
                  .id("iso-tabs")
                  .px(7)
                  .py(2)
                  .rounded(5)
                  .bg(this.isolation === "tabs" ? t.accent : t.surface)
                  .text_size(10.5)
                  .text_color(this.isolation === "tabs" ? t.accent_foreground : t.muted)
                  .cursor_pointer()
                  .on_click((_e, cx) => this.toggleIsolation("tabs", cx))
                  .child("Same-Checkout Tabs"),
              ),
          ),
      )
      .child(
        div()
          .relative()
          .flex_1()
          .min_h(0)
          .child(
            v_flex()
              .id("stampede-agents")
              .size_full()
              .gap(6)
              .overflow_y_scroll()
              .children(shownAgents.map((a) => this.renderAgentRow(t, a)))
              .when(this.loadingAgents, (el) => el.child(div().p(10).text_color(t.dim).child("Detecting installed harnesses…"))),
          )
          .child(Scrollbar.vertical("stampede-agents").absolute().inset_0()),
      )
      .child(
        Input.new(this.goalInput)
          .h(34)
          .px(10)
          .items_center()
          .rounded(7)
          .border(1)
          .border_color(t.input)
          .bg(t.background)
          .text_color(t.foreground),
      )
      .when(Boolean(this.statusMsg), (el) => el.child(div().text_size(11.5).text_color(t.done).child(this.statusMsg)))
      .when(Boolean(this.error), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(this.error)))
      .child(
        h_flex()
          .justify_between()
          .items_center()
          .child(div().text_size(11).text_color(t.dim).child("Opens Leader tab + live Stampede dashboard on the right"))
          .child(
            div()
              .id("stampede-start")
              .px(14)
              .py(7)
              .rounded(7)
              .bg(t.accent)
              .text_size(12.8)
              .font_semibold()
              .text_color(t.accent_foreground)
              .cursor_pointer()
              .hover((s) => s.bg(t.solid).text_color(t.solid_foreground))
              .on_click((_e, cx) => this.startStampede(cx))
              .child("Start Coordinated Stampede →"),
          ),
      );
  }
}
