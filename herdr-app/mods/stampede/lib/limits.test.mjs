import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  SCAN_LINES,
  DEFAULT_EXHAUSTED_MS,
  normalizeHarness,
  parseResetTime,
  detectUsageLimit,
  createLimitBook,
  pickFallback,
} from "./limits.js";

const fixtureUrl = new URL("../../../../src/fixtures/limit-screens.json", import.meta.url);
const fixture = JSON.parse(fs.readFileSync(fixtureUrl, "utf8"));

// Thursday 2026-11-12 10:00 local time.
const NOW = new Date(2026, 10, 12, 10, 0, 0, 0).getTime();
const at = (dayOffset, h, m = 0) => new Date(2026, 10, 12 + dayOffset, h, m, 0, 0).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;

describe("limit-screens fixture", () => {
  test("fixture now matches the test clock", () => {
    assert.equal(new Date(fixture.now).getTime(), NOW);
  });

  for (const c of fixture.positive) {
    test(`positive: ${c.name}`, () => {
      assert.equal(c.source, "reconstructed");
      const r = detectUsageLimit(c.harness, c.screen, NOW);
      assert.ok(r, "expected a usage-limit detection");
      assert.equal(r.harness, normalizeHarness(c.harness));
      assert.equal(r.kind, c.expect.kind);
      assert.ok(r.line.length > 0);
      const e = c.expect;
      if ("resetAtMs" in e) assert.equal(r.resetAt, e.resetAtMs);
      if ("resetInMs" in e) assert.equal(r.resetAt, NOW + e.resetInMs);
      if (e.resetLocal) {
        const [h, m] = e.resetLocal.split(":").map(Number);
        const d = new Date(r.resetAt);
        assert.equal(d.getHours(), h);
        assert.equal(d.getMinutes(), m);
        if ("dayOffset" in e) assert.equal(r.resetAt, at(e.dayOffset, h, m));
        if ("weekday" in e) {
          assert.equal(d.getDay(), e.weekday);
          assert.ok(r.resetAt > NOW && r.resetAt - NOW <= 7 * 24 * HOUR);
        }
      }
    });
  }

  for (const c of fixture.negative) {
    test(`negative: ${c.name}`, () => {
      assert.equal(detectUsageLimit(c.harness, c.screen, NOW), null);
      // Must also be negative for every other harness's pattern set.
      for (const h of ["claude", "codex", "agy", "unknown"]) {
        assert.equal(detectUsageLimit(h, c.screen, NOW), null, `harness ${h}`);
      }
    });
  }
});

describe("detectUsageLimit", () => {
  test("empty input returns null", () => {
    assert.equal(detectUsageLimit("claude", "", NOW), null);
    assert.equal(detectUsageLimit("claude", null, NOW), null);
    assert.equal(detectUsageLimit("claude", undefined, NOW), null);
  });

  test("harness-specific patterns: codex wording does not fire for agy", () => {
    const screen = "■ You've hit your usage limit. Try again in 5m.";
    assert.ok(detectUsageLimit("codex", screen, NOW));
    assert.ok(detectUsageLimit("claude", screen, NOW));
    assert.equal(detectUsageLimit("agy", screen, NOW), null);
  });

  test("claude 'You've hit your limit' does not fire for codex (requires 'usage limit')", () => {
    assert.equal(detectUsageLimit("codex", "You've hit your limit · resets 3pm", NOW), null);
  });

  test("unknown harness uses all pattern sets", () => {
    const r = detectUsageLimit("mystery", "RESOURCE_EXHAUSTED", NOW);
    assert.equal(r.harness, "mystery");
    assert.equal(r.kind, "exhausted");
  });

  test("antigravity is normalized to agy", () => {
    const r = detectUsageLimit("antigravity", "✕ [API Error: quota exceeded]", NOW);
    assert.equal(r.harness, "agy");
  });

  test("only the last SCAN_LINES non-empty lines are inspected", () => {
    const filler = Array.from({ length: SCAN_LINES - 1 }, (_, i) => `out ${i}`);
    const inside = ["Claude usage limit reached.", "", "", ...filler].join("\n");
    assert.ok(detectUsageLimit("claude", inside, NOW), "blank lines do not count");
    const outside = ["Claude usage limit reached.", ...filler, "one more"].join("\n");
    assert.equal(detectUsageLimit("claude", outside, NOW), null);
  });

  test("returns the most recent matching line", () => {
    const screen = "⎿ 5-hour limit reached ∙ resets 1pm\nstuff\n⎿ Weekly limit reached ∙ resets 2pm";
    const r = detectUsageLimit("claude", screen, NOW);
    assert.match(r.line, /^Weekly/);
    assert.equal(r.resetAt, at(0, 14));
  });

  test("reset hint on the following line is picked up", () => {
    const screen = "  ⎿  Claude usage limit reached.\n     Your limit will reset at 6pm.\n> ";
    assert.equal(detectUsageLimit("claude", screen, NOW).resetAt, at(0, 18));
  });

  test("unparseable reset -> resetAt null", () => {
    const r = detectUsageLimit("claude", "Claude usage limit reached. Resets Oct 7.", NOW);
    assert.equal(r.resetAt, null);
  });

  test("strips ANSI escape sequences and CRLF", () => {
    const r = detectUsageLimit("codex", "\x1b[31m■ You've hit your usage limit.\x1b[0m Try again in 1h\r\n› ", NOW);
    assert.equal(r.resetAt, NOW + HOUR);
  });

  test("line is reported without TUI glyphs", () => {
    const r = detectUsageLimit("claude", "  ⎿  Claude usage limit reached.", NOW);
    assert.equal(r.line, "Claude usage limit reached.");
  });

  const codeLines = [
    ["equals", 'const msg = Claude usage limit reached'],
    ["paren", 'throw new Error(Claude usage limit reached)'],
    ["brace", "{ Claude usage limit reached"],
    ["comment", "// Claude usage limit reached"],
    ["hash", "# Claude usage limit reached"],
    ["double quotes", '"Claude usage limit reached"'],
    ["single quotes", "'Claude usage limit reached'"],
    ["backticks", "`Claude usage limit reached`"],
    ["line number gutter", "123 Claude usage limit reached"],
    ["indented line number", "   42  Claude usage limit reached"],
    ["diff plus", "+Claude usage limit reached"],
    ["diff minus", "- Claude usage limit reached"],
    ["pipe gutter", "| Claude usage limit reached"],
    ["mid-sentence prose", "We show a banner when Claude usage limit reached appears."],
    ["assignment after phrase", "Claude usage limit reached = true"],
  ];
  for (const [name, line] of codeLines) {
    test(`rejects code-like line: ${name}`, () => {
      assert.equal(detectUsageLimit("claude", line, NOW), null);
    });
  }

  test("allows a short error label before the phrase", () => {
    assert.ok(detectUsageLimit("codex", "■ stream error: Rate limit reached for gpt-5", NOW));
  });

  test("RESOURCE_EXHAUSTED inside JSON only counts behind an API Error marker", () => {
    assert.equal(detectUsageLimit("agy", '{"status":"RESOURCE_EXHAUSTED"}', NOW), null);
    assert.ok(detectUsageLimit("agy", '✕ [API Error: {"status":"RESOURCE_EXHAUSTED"}]', NOW));
    assert.equal(detectUsageLimit("agy", '+ [API Error: {"status":"RESOURCE_EXHAUSTED"}]', NOW), null);
  });

  test("codex rate limit is throttled, usage limit is exhausted", () => {
    assert.equal(detectUsageLimit("codex", "Rate limit reached for gpt-5", NOW).kind, "throttled");
    assert.equal(detectUsageLimit("codex", "You've hit your usage limit.", NOW).kind, "exhausted");
  });
});

describe("parseResetTime", () => {
  const cases = [
    ["resets 3pm", at(0, 15)],
    ["resets 3 PM", at(0, 15)],
    ["resets at 15:00", at(0, 15)],
    ["reset at 3:30 PM (Europe/London)", at(0, 15, 30)],
    ["resets 9am (already passed)", at(1, 9)],
    ["resets at 10:00", at(1, 10)], // exactly now counts as passed
    ["resets at 10:01", at(0, 10, 1)],
    ["resets 12am", at(1, 0)],
    ["resets 12pm", at(0, 12)],
    ["resets at 0:15", at(1, 0, 15)],
    ["resets 11:59 p.m.", at(0, 23, 59)],
    ["Try again at 3:45 PM.", at(0, 15, 45)],
    ["resets Mon 9am", at(4, 9)], // Thu -> Mon
    ["resets Thursday 9am", at(7, 9)], // same weekday, time passed -> next week
    ["resets Thu 11am", at(0, 11)], // same weekday, later today
    ["resets Fri, 8:00", at(1, 8)],
    ["try again in 2h 13m", NOW + 2 * HOUR + 13 * MIN],
    ["try again in 2h13m", NOW + 2 * HOUR + 13 * MIN],
    ["try again in 2 days 3 hours 4 minutes", NOW + 2 * 24 * HOUR + 3 * HOUR + 4 * MIN],
    ["try again in 1 hour, 5 minutes and 30 seconds", NOW + HOUR + 5 * MIN + 30_000],
    ["Please retry in 45s.", NOW + 45_000],
    ["resets in 90 min", NOW + 90 * MIN],
    ["reset after 1.5h", NOW + 1.5 * HOUR],
    ["Claude AI usage limit reached|1794470400", 1794470400000],
    ["Claude AI usage limit reached|1794470400123", 1794470400123],
  ];
  for (const [text, expected] of cases) {
    test(text, () => assert.equal(parseResetTime(text, NOW), expected));
  }

  const nulls = [
    "",
    "resets 5",
    "resets at 25:00",
    "resets 13pm",
    "resets at 9:75",
    "resets Oct 7",
    "please try again later",
    "try again in a bit",
  ];
  for (const text of nulls) {
    test(`null: ${JSON.stringify(text)}`, () => assert.equal(parseResetTime(text, NOW), null));
  }

  test("default now is Date.now()", () => {
    const before = Date.now();
    const r = parseResetTime("try again in 10s");
    assert.ok(r >= before + 10_000 && r <= Date.now() + 10_000);
  });

  test("rolls over month boundary", () => {
    const eom = new Date(2026, 10, 30, 23, 0).getTime();
    assert.equal(parseResetTime("resets 1am", eom), new Date(2026, 11, 1, 1, 0).getTime());
  });
});

describe("createLimitBook", () => {
  test("mark/isExhausted until resetAt", () => {
    const book = createLimitBook();
    book.mark("codex", { kind: "exhausted", resetAt: NOW + HOUR, line: "x" }, NOW);
    assert.equal(book.isExhausted("codex", NOW), true);
    assert.equal(book.isExhausted("codex", NOW + HOUR - 1), true);
    assert.equal(book.isExhausted("codex", NOW + HOUR), false);
    assert.equal(book.isExhausted("claude", NOW), false);
  });

  test("null resetAt defaults to 60 minutes from mark", () => {
    const book = createLimitBook();
    book.mark("claude", { kind: "exhausted", resetAt: null }, NOW);
    assert.equal(book.isExhausted("claude", NOW + DEFAULT_EXHAUSTED_MS - 1), true);
    assert.equal(book.isExhausted("claude", NOW + DEFAULT_EXHAUSTED_MS), false);
    assert.equal(DEFAULT_EXHAUSTED_MS, 60 * MIN);
  });

  test("mark accepts a detectUsageLimit result directly", () => {
    const info = detectUsageLimit("codex", "You've hit your usage limit. Try again in 30m.", NOW);
    const book = createLimitBook();
    book.mark(info.harness, info, NOW);
    assert.equal(book.isExhausted("codex", NOW + 29 * MIN), true);
    assert.equal(book.isExhausted("codex", NOW + 30 * MIN), false);
  });

  test("harness aliases share an entry", () => {
    const book = createLimitBook();
    book.mark("antigravity", { resetAt: NOW + HOUR }, NOW);
    assert.equal(book.isExhausted("agy", NOW), true);
    book.clear("agy");
    assert.equal(book.isExhausted("antigravity", NOW), false);
  });

  test("clear removes the entry", () => {
    const book = createLimitBook();
    book.mark("claude", {}, NOW);
    book.clear("claude");
    assert.equal(book.isExhausted("claude", NOW), false);
    assert.equal(book.get("claude"), null);
  });

  test("remarking replaces the entry", () => {
    const book = createLimitBook();
    book.mark("claude", { resetAt: NOW + HOUR }, NOW);
    book.mark("claude", { resetAt: NOW + 2 * HOUR }, NOW);
    assert.equal(book.isExhausted("claude", NOW + 90 * MIN), true);
  });

  test("snapshot is JSON-serializable and restore round-trips", () => {
    const book = createLimitBook();
    book.mark("codex", { kind: "throttled", resetAt: NOW + MIN, line: "Rate limit reached" }, NOW);
    book.mark("claude", { kind: "exhausted", resetAt: null }, NOW);
    const snap = JSON.parse(JSON.stringify(book.snapshot()));
    assert.equal(snap.version, 1);
    const restored = createLimitBook.restore(snap);
    assert.deepEqual(restored.snapshot(), book.snapshot());
    assert.equal(restored.isExhausted("claude", NOW + 59 * MIN), true);
    assert.equal(restored.get("codex").kind, "throttled");
    assert.deepEqual(createLimitBook(snap).snapshot(), book.snapshot());
  });

  test("snapshot does not leak internal state", () => {
    const book = createLimitBook();
    book.mark("codex", { resetAt: NOW + MIN }, NOW);
    book.snapshot().entries.codex.until = 0;
    assert.equal(book.isExhausted("codex", NOW), true);
  });

  test("restore tolerates garbage", () => {
    for (const bad of [null, undefined, 42, "x", [], { entries: { codex: { until: "soon" } } }, { codex: null }]) {
      const b = createLimitBook.restore(bad);
      assert.deepEqual(b.snapshot(), { version: 1, entries: {} });
    }
  });

  test("instance restore replaces state", () => {
    const a = createLimitBook();
    a.mark("codex", { resetAt: NOW + HOUR }, NOW);
    const b = createLimitBook();
    b.mark("claude", { resetAt: NOW + HOUR }, NOW);
    b.restore(a.snapshot());
    assert.equal(b.isExhausted("claude", NOW), false);
    assert.equal(b.isExhausted("codex", NOW), true);
  });

  test("prune drops expired entries", () => {
    const book = createLimitBook();
    book.mark("codex", { resetAt: NOW + MIN }, NOW);
    book.mark("claude", { resetAt: NOW + HOUR }, NOW);
    book.prune(NOW + 2 * MIN);
    assert.deepEqual(Object.keys(book.snapshot().entries), ["claude"]);
  });
});

describe("pickFallback", () => {
  const workers = ["claude", "codex", "antigravity"];

  test("prefers the fallback list order", () => {
    const book = createLimitBook();
    assert.equal(pickFallback("claude", ["agy", "codex"], workers, book, NOW), "agy");
  });

  test("falls through to workers order", () => {
    const book = createLimitBook();
    assert.equal(pickFallback("claude", [], workers, book, NOW), "codex");
    assert.equal(pickFallback("claude", undefined, workers, book, NOW), "codex");
  });

  test("skips preferred and exhausted harnesses", () => {
    const book = createLimitBook();
    book.mark("codex", { resetAt: NOW + HOUR }, NOW);
    assert.equal(pickFallback("claude", ["claude", "codex"], workers, book, NOW), "agy");
  });

  test("exhaustion expires", () => {
    const book = createLimitBook();
    book.mark("codex", { resetAt: NOW + HOUR }, NOW);
    assert.equal(pickFallback("claude", ["codex"], workers, book, NOW + HOUR), "codex");
  });

  test("normalizes aliases on both sides", () => {
    const book = createLimitBook();
    assert.equal(pickFallback("antigravity", ["agy"], ["antigravity", "claude"], book, NOW), "claude");
  });

  test("accepts worker objects", () => {
    const book = createLimitBook();
    assert.equal(pickFallback("claude", [], [{ key: "claude" }, { key: "antigravity" }], book, NOW), "agy");
  });

  test("null when all are exhausted or none exist", () => {
    const book = createLimitBook();
    book.mark("codex", {}, NOW);
    book.mark("agy", {}, NOW);
    assert.equal(pickFallback("claude", ["codex"], workers, book, NOW), null);
    assert.equal(pickFallback("claude", [], [], book, NOW), null);
    assert.equal(pickFallback("claude", null, null, null, NOW), null);
  });

  test("works without a book", () => {
    assert.equal(pickFallback("codex", null, workers, undefined, NOW), "claude");
  });
});

describe("module constraints", () => {
  test("limits.js has no imports", () => {
    const src = fs.readFileSync(new URL("./limits.js", import.meta.url), "utf8");
    assert.doesNotMatch(src, /^\s*import\s/m);
    assert.doesNotMatch(src, /\bimport\s*\(/);
    assert.doesNotMatch(src, /\brequire\s*\(/);
  });
});
