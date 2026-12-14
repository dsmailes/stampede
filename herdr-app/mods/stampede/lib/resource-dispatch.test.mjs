import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { getRun, putRun } from "./runs.js";
import { workerRoundOutcome } from "./worker-completion.js";

// Supply the app APIs so the tests can drive the real dispatch and poll methods without Herdr.
const mockModules = {
  "gpui-kit": "export class View {} export const div = null, svg = null, image = null;",
  "gpui-base": "export const v_flex = null, h_flex = null, InputState = null, Input = null, Scrollbar = null;",
  herdr: `
    const app = globalThis.stampedeDispatchTest;
    export const { spaces, terminals, run, exec, shared, setShared } = app;
    export const panes = () => [], agents = () => [], notify = () => {};
    export const knownAgents = null, hc = null, home = null, theme = null,
      props = null, closeOverlay = null, openOverlay = null, focused = null, readTextFile = null;
  `,
};
const loader = `
  const modules = ${JSON.stringify(mockModules)};
  export function resolve(specifier, context, next) {
    if (!Object.hasOwn(modules, specifier)) return next(specifier, context);
    return { url: "data:text/javascript," + encodeURIComponent(modules[specifier]), shortCircuit: true };
  }
`;
register(`data:text/javascript,${encodeURIComponent(loader)}`, import.meta.url);

const saved = new Map();
const opened = [];
const workers = new Map();
const store = { get: (key) => saved.get(key), set: (key, value) => saved.set(key, value) };
globalThis.stampedeDispatchTest = {
  spaces: () => [{ id: "space" }, { id: "other-space" }],
  terminals: () => [...workers.values()],
  shared: store.get,
  setShared: store.set,
  exec: async (_binary, args) => ({ code: args[0] === "show-ref" ? 1 : 0 }),
  run(command, options) {
    assert.equal(command, "tab.new");
    opened.push(options);
    const terminal = `terminal-${opened.length}`;
    // A new worker can report idle before processing its task prompt.
    workers.set(terminal, { address: terminal, state: "live", status: "idle", turn: 0 });
    return { tab: `tab-${opened.length}`, terminal, space: options.space };
  },
};
const { default: StampedeMod } = await import("../main.js");

function fixture() {
  saved.clear();
  opened.length = 0;
  workers.clear();
  const mod = new StampedeMod();
  mod.dispatching = new Map();
  mod.switching = new Set();
  mod.agentFor = () => ({ run: ["worker"] });
  mod.refreshCoreFacts = () => {};
  mod.freshCoreFacts = () => workers;
  mod.worktreeTargetIssue = async () => null;
  mod.linkNodeModules = async () => {};
  const pending = [];
  const cx = { notify() {}, spawn(fn) { pending.push(fn(cx)); } };
  const tasks = (id) => getRun(store, id).tasks;
  function newRun(id, spaceId) {
    return putRun(store, { id, spaceId, phase: "planning", isolation: "tabs", repo: "/repo", workers: ["codex"], tasks: [] });
  }
  async function dispatch(r, resources, tasks, extra = {}) {
    const found = {
      status: "ok",
      plan: { planId: `round-${(r.round ?? 0) + 1}`, approvedByUser: true, resources, tasks, ...extra },
    };
    const { issue, plan, planId } = await mod.interpretMarker(r, found, false, cx);
    assert.equal(issue, undefined, issue?.message);
    const lease = { resources: plan.resources, script: "/lease", root: "/locks" };
    await mod.dispatchResolved(r.id, r, plan, planId, r.dispatchedPlanIds ?? [], cx, [], lease, "/worktrees", "main");
  }
  async function poll(id) {
    mod.resumeResourceQueue(getRun(store, id), cx);
    await Promise.all(pending.splice(0));
  }
  return { mod, cx, tasks, newRun, dispatch, poll };
}

function task(id, needs, name = "port") {
  return {
    id, needs, write_scope: [`${id}/**`],
    title: `Use {{resource:${name}}}`, request: `Start on {{resource:${name}}}`,
  };
}

test("fixed needs wait without settling the round and start when the holder settles", async () => {
  const { mod, tasks, newRun, dispatch, poll } = fixture();
  const r = newRun("fixed", "space");
  await dispatch(r, { port: "3001" }, [task("first", ["port"]), task("second", ["port"]), task("legacy")]);
  assert.deepEqual(opened.map((worker) => worker.name), ["first (codex)", "legacy (codex)"]);
  assert.match(opened[1].task, /Start on 3001/);
  const [first, second] = tasks(r.id);
  assert.equal(second.resourceQueue.waitingFor, "port=3001");
  assert.equal(second.launchError, undefined);
  assert.equal(mod.findWorkerLiveStatus(r, second).status, "waiting");
  assert.equal(mod.canRelaunch("waiting", second, r), false);
  await poll(r.id);
  assert.equal(opened.length, 2);
  workers.get(first.terminal).turn = 1;
  workers.get(tasks(r.id)[2].terminal).status = "done";
  assert.equal(workerRoundOutcome(mod.completionEntries(getRun(store, r.id), workers)), null);
  await poll(r.id);
  assert.equal(opened.length, 3);
  assert.equal(tasks(r.id)[1].request, "Start on 3001");
  assert.equal(tasks(r.id)[1].resourceQueue, null);
});

test("range assignments are distinct while held and their values reach the prompt and lease", async () => {
  const { mod, tasks, newRun, dispatch, poll } = fixture();
  const r = newRun("range", "space");
  await dispatch(r, { port: "3001-3002", spare: "9000-9001" }, [
    task("first", ["port"]), task("second", ["port"]), task("third", ["port"]),
  ]);
  assert.deepEqual(tasks(r.id).slice(0, 2).map((row) => row.title), ["Use 3001", "Use 3002"]);
  assert.deepEqual(tasks(r.id).slice(0, 2).map((row) => row.resources), [{ port: "3001" }, { port: "3002" }]);
  assert.equal(tasks(r.id)[2].resourceQueue.waitingFor, "port=3001-3002");
  assert.match(opened[1].task, /--root \/locks port-3002 -- <command>/);
  assert.match(opened[1].task, /Start on 3002/);
  assert.doesNotMatch(opened[1].task, /3001-3002|9000-9001/);
  workers.get(tasks(r.id)[1].terminal).status = "done";
  await poll(r.id);
  assert.equal(tasks(r.id)[2].resources.port, "3002");
  assert.equal(mod.reserveReplacementResources(getRun(store, r.id), tasks(r.id)[1]), false);
});

test("needs hold by resource name and value across runs", async () => {
  const { tasks, newRun, dispatch, poll } = fixture();
  const first = newRun("one", "space");
  const other = newRun("two", "other-space");
  await dispatch(first, { port: "3001" }, [task("first", ["port"])]);
  await dispatch(other, { port: "3001", sim: "3001" }, [
    task("simulator", ["sim"], "sim"), task("same-port", ["port"]),
  ]);
  assert.deepEqual(opened.map((worker) => worker.name), ["first (codex)", "simulator (codex)"]);
  assert.equal(tasks(other.id)[0].resourceQueue, null);
  assert.equal(tasks(other.id)[1].resourceQueue.waitingFor, "port=3001");
  workers.get(tasks(first.id)[0].terminal).state = "finished";
  await poll(other.id);
  assert.equal(opened[2].name, "same-port (codex)");
  assert.match(opened[2].task, /port-3001/);
});

test("a concurrent round carries queued tasks and keeps their original launch context", async () => {
  const { tasks, newRun, dispatch, poll } = fixture();
  const r = newRun("concurrent", "space");
  await dispatch(r, { port: "3001" }, [task("first", ["port"]), task("queued", ["port"])]);
  const roundOne = getRun(store, r.id);
  await dispatch({ ...roundOne, repo: "/another-repo" }, { port: "3001-3002" }, [task("new", ["port"])], {
    isolation: "worktrees", concurrent: true,
  });
  assert.equal(tasks(r.id)[1].carriedFrom, 1);
  assert.equal(tasks(r.id)[2].resources.port, "3002");
  assert.equal(opened[1].folder, "/worktrees/stampede-new");
  workers.get(tasks(r.id)[0].terminal).status = "done";
  await poll(r.id);
  assert.equal(opened[2].folder, "/repo");
  assert.equal(tasks(r.id)[1].resources.port, "3001");
});

test("a worktree being prepared already holds its assigned resource", async () => {
  const { mod, tasks, newRun, dispatch, poll } = fixture();
  const first = newRun("worktree", "space");
  const other = newRun("queued", "other-space");
  let finishPreparation;
  mod.worktreeTargetIssue = () => new Promise((resolve) => { finishPreparation = resolve; });
  const starting = dispatch(first, { port: "3001" }, [task("first", ["port"])], { isolation: "worktrees" });
  await Promise.resolve();
  assert.equal(tasks(first.id)[0].resourceStarting, true);
  await dispatch(other, { port: "3001" }, [task("second", ["port"])]);
  assert.equal(tasks(other.id)[0].resourceQueue.waitingFor, "port=3001");
  assert.equal(opened.length, 0);
  finishPreparation("worktree volume unavailable");
  await starting;
  assert.match(tasks(first.id)[0].launchError, /worktree volume unavailable/);
  await poll(other.id);
  assert.deepEqual(opened.map((worker) => worker.name), ["second (codex)"]);
});

test("the live Leader marker path rejects range references without needs", async () => {
  const { mod, cx, newRun } = fixture();
  const r = newRun("invalid", "space");
  const result = await mod.interpretMarker(r, {
    status: "ok",
    plan: { approvedByUser: true, resources: { port: "3001-3002" }, tasks: [task("invalid")] },
  }, false, cx);
  assert.match(result.issue.message, /tasks\[0\]\.title.*range resource "port".*needs/);
  assert.equal(result.plan, undefined);
  assert.equal(opened.length, 0);
});
