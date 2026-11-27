import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { diskCheck, diskPaths } from "./disk.js";

const REPO = "/work/repo";
const KIB_PER_GIB = 1_048_576;
const DF_HEADER = "Filesystem 1024-blocks Used Available Capacity Mounted on";

function dfResult(available, mount = "/mnt/data") {
  return {
    code: 0,
    stdout: `${DF_HEADER}\n/dev/disk1 104857600 73400320 ${available} 70% ${mount}\n`,
  };
}

describe("diskPaths", () => {
  test("includes root, /tmp, and the repo without configuration", () => {
    assert.deepEqual(diskPaths(REPO), ["/", "/tmp", REPO]);
  });

  test("trims CRLF-separated entries and keeps only absolute paths without NUL", () => {
    const configured = " \t/mnt/build cache \t\r\nrelative/path\r\n./local\r\n/mnt/bad\0path\r\n\t\r\n /opt/cache\r\n";
    assert.deepEqual(diskPaths(REPO, configured), ["/", "/tmp", REPO, "/mnt/build cache", "/opt/cache"]);
  });

  test("keeps only the first eight valid extra paths", () => {
    const extras = Array.from({ length: 10 }, (_, i) => `/extra/${i + 1}`);
    const configured = ["relative/path", ...extras].join("\n");
    assert.deepEqual(diskPaths(REPO, configured), ["/", "/tmp", REPO, ...extras.slice(0, 8)]);
  });

  test("de-duplicates built-in and configured paths after trimming", () => {
    const configured = [" / ", "/tmp", REPO, "/mnt/data", " /mnt/data ", "/opt/cache"].join("\n");
    assert.deepEqual(diskPaths(REPO, configured), ["/", "/tmp", REPO, "/mnt/data", "/opt/cache"]);
  });
});

describe("diskCheck", () => {
  test("returns null above 25 GiB available", () => {
    assert.equal(diskCheck(REPO, dfResult(30 * KIB_PER_GIB)), null);
  });

  test("returns null at exactly 25 GiB available", () => {
    assert.equal(diskCheck(REPO, dfResult(25 * KIB_PER_GIB)), null);
  });

  const thresholds = [
    ["warns 1 KiB below 25 GiB", 25 * KIB_PER_GIB - 1, false, /25\.0 GiB free/],
    ["warns at exactly 15 GiB", 15 * KIB_PER_GIB, false, /15\.0 GiB free/],
    ["holds 1 KiB below 15 GiB", 15 * KIB_PER_GIB - 1, true, /15\.0 GiB free/],
  ];
  for (const [name, available, hold, message] of thresholds) {
    test(name, () => {
      const result = diskCheck(REPO, dfResult(available));
      assert.equal(result.hold, hold);
      assert.match(result.message, message);
    });
  }

  const unavailableResults = [
    ["a non-zero exit code", { ...dfResult(10 * KIB_PER_GIB), code: 1 }],
    ["a missing result", undefined],
    ["empty stdout", { code: 0, stdout: "" }],
    ["header-only output", { code: 0, stdout: `${DF_HEADER}\n` }],
    ["a non-numeric Available value", dfResult("123KiB")],
  ];
  for (const [name, result] of unavailableResults) {
    test(`reports free space unavailable for ${name}`, () => {
      const check = diskCheck(REPO, result);
      assert.equal(check.hold, false);
      assert.match(check.message, /free space unavailable/);
    });
  }

  test("includes the full mount label, rounded GiB, and checked path", () => {
    const mount = "/Volumes/Shared Build Cache";
    const checkedPath = `${mount}/stampede`;
    const result = diskCheck(checkedPath, dfResult(18.75 * KIB_PER_GIB, mount));
    assert.ok(result.message.startsWith(`${mount}:`));
    assert.match(result.message, /18\.8 GiB free/);
    assert.ok(result.message.includes(`checked ${checkedPath}`));
  });
});
