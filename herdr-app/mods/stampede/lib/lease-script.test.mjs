import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, readFile, rm, writeFile, access } from "node:fs/promises";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../bin/stampede-lease", import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "stampede-lease-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function launch(root, args, options = {}) {
  return spawn("sh", [script, "--root", root, ...args], { stdio: ["ignore", "pipe", "pipe"], ...options });
}

function collect(child) {
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const done = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr })));
  return { done, stdout: () => stdout, stderr: () => stderr };
}

async function waitFor(predicate, timeout = 3000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate()) return;
    await delay(20);
  }
  assert.fail("condition did not become true before timeout");
}

test("acquires and releases a lease", async (t) => {
  const root = await fixture(t);
  const child = launch(root, ["device-1", "--", "sh", "-c", "test -f \"$1/device-1.lease/owner\"", "sh", root]);
  const result = await collect(child).done;
  assert.equal(result.code, 0, result.stderr);
  await assert.rejects(access(path.join(root, "device-1.lease")));
});

test("a second caller waits until the first exits", async (t) => {
  const root = await fixture(t);
  const first = launch(root, ["shared", "--", "sh", "-c", "sleep 0.45"]);
  const firstResult = collect(first);
  await waitFor(async () => {
    try { await access(path.join(root, "shared.lease", "owner")); return true; } catch { return false; }
  });
  const second = launch(root, ["shared", "--", "sh", "-c", "echo acquired"]);
  const secondResult = await collect(second).done;
  assert.equal((await firstResult.done).code, 0);
  assert.equal(secondResult.code, 0, secondResult.stderr);
  assert.match(secondResult.stdout, /acquired/);
  assert.match(secondResult.stderr, /holder pid .*command sh -c sleep 0\.45/);
});

test("times out and prints the holder owner record", async (t) => {
  const root = await fixture(t);
  const lock = path.join(root, "busy.lease");
  await mkdir(lock);
  await writeFile(path.join(lock, "owner"), `resource=busy\npid=${process.pid}\nacquired_at=2026-11-17T00:00:00Z\ncommand=held command\n`);
  const result = await collect(launch(root, ["--timeout", "1", "busy", "--", "true"])).done;
  assert.equal(result.code, 1);
  assert.match(result.stderr, /timed out/);
  assert.match(result.stderr, /command=held command/);
});

test("reclaims a lock with a dead numeric pid", async (t) => {
  const root = await fixture(t);
  const lock = path.join(root, "stale.lease");
  await mkdir(lock);
  await writeFile(path.join(lock, "owner"), "resource=stale\npid=99999999\nacquired_at=2026-11-17T00:00:00Z\ncommand=old\n");
  const result = await collect(launch(root, ["stale", "--", "true"])).done;
  assert.equal(result.code, 0, result.stderr);
  await assert.rejects(access(lock));
});

test("does not reclaim a malformed owner record", async (t) => {
  const root = await fixture(t);
  const lock = path.join(root, "broken.lease");
  await mkdir(lock);
  await writeFile(path.join(lock, "owner"), "pid=not-a-pid\ncommand=unknown\n");
  const result = await collect(launch(root, ["--timeout", "0", "broken", "--", "true"])).done;
  assert.equal(result.code, 1);
  assert.match(result.stderr, /malformed or missing owner record/);
  assert.equal(await readFile(path.join(lock, "owner"), "utf8"), "pid=not-a-pid\ncommand=unknown\n");
});

test("passes through the command exit status", async (t) => {
  const root = await fixture(t);
  const result = await collect(launch(root, ["status", "--", "sh", "-c", "exit 37"])).done;
  assert.equal(result.code, 37);
});

test("TERM reaches the child and releases the lease", async (t) => {
  const root = await fixture(t);
  const child = launch(root, ["term", "--", "sh", "-c", "exec sleep 30"]);
  const processResult = collect(child);
  const lock = path.join(root, "term.lease");
  await waitFor(async () => {
    try { await access(path.join(lock, "owner")); return true; } catch { return false; }
  });
  child.kill("SIGTERM");
  const result = await processResult.done;
  assert.equal(result.code, 143);
  await assert.rejects(access(lock));
});

test("--status lists name, pid, alive/dead state and acquired_at", async (t) => {
  const root = await fixture(t);
  const lock = path.join(root, "simulator-ABC.lease");
  await mkdir(lock);
  await writeFile(path.join(lock, "owner"), `resource=simulator-ABC\npid=${process.pid}\nacquired_at=2026-11-17T01:02:03Z\ncommand=run tests\n`);
  const result = await collect(spawn("sh", [script, "--status", "--root", root], { stdio: ["ignore", "pipe", "pipe"] })).done;
  assert.equal(result.code, 0);
  assert.match(result.stdout, /name\s+pid\s+state\s+acquired_at/);
  assert.match(result.stdout, /simulator-ABC\s+\d+\s+alive\s+2026-11-17T01:02:03Z/);
});

test("interoperates with a ghostwriter-format lock directory", async (t) => {
  const root = await fixture(t);
  const lock = path.join(root, "simulator-UDID.lease");
  await mkdir(lock);
  await writeFile(path.join(lock, "owner"), `resource=simulator-UDID\npid=${process.pid}\nacquired_at=2026-11-17T01:02:03Z\ncommand=xcrun simctl boot\n`);
  const result = await collect(launch(root, ["--timeout", "0", "simulator-UDID", "--", "true"])).done;
  assert.equal(result.code, 1);
  assert.match(result.stderr, /holder pid .*command xcrun simctl boot/);
  assert.match(result.stderr, /resource=simulator-UDID/);
});

test("rejects invalid lease names", async (t) => {
  const root = await fixture(t);
  const result = await collect(launch(root, ["bad/name", "--", "true"])).done;
  assert.equal(result.code, 2);
});
