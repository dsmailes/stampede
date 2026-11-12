/**
 * @fileoverview Usage-limit screen detection for Stampede worker panes.
 *
 * Pure logic, no imports (Herdr mod runtime constraint). Works on the VISIBLE
 * SCREEN TEXT of a worker pane and only fires on the agent CLI's own wording,
 * never on code, diffs or prose that merely mention "rate limit" / "usage limit".
 */

/** How many trailing non-empty screen lines are inspected. */
export const SCAN_LINES = 25;
/** Default exhaustion window when the CLI did not say when the limit resets. */
export const DEFAULT_EXHAUSTED_MS = 60 * 60 * 1000;

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Normalize a harness name (antigravity -> agy). Accepts strings or worker-like
 * objects ({ key } / { harness } / { kind }).
 * @param {any} h
 * @returns {string}
 */
export function normalizeHarness(h) {
  let s = h;
  if (s && typeof s === "object") s = s.harness || s.key || s.kind || "";
  s = String(s || "").trim().toLowerCase();
  if (s === "antigravity") return "agy";
  if (s === "claude-code" || s === "claude_code") return "claude";
  return s;
}

/**
 * Pattern tables. Each entry: re (matched against the line after leading TUI
 * glyphs are stripped), kind, and optional `marker` (the line starts with a
 * trusted CLI error marker, so code-shape checks are skipped).
 */
const CLAUDE_PATTERNS = [
  { re: /\bClaude(?: AI)? usage limit reached\b/i, kind: "exhausted" },
  { re: /\b(?:5|five)[- ]hour limit reached\b/i, kind: "exhausted" },
  { re: /\b(?:weekly|opus|sonnet)(?: \w+)? limit reached\b/i, kind: "exhausted" },
  { re: /\bYou(?:'|’)?ve hit your (?:usage )?limit\b/i, kind: "exhausted" },
  { re: /\bYou have hit your (?:usage )?limit\b/i, kind: "exhausted" },
];

const CODEX_PATTERNS = [
  { re: /\bYou(?:'|’)?ve hit your usage limit\b/i, kind: "exhausted" },
  { re: /\bYou have hit your usage limit\b/i, kind: "exhausted" },
  { re: /\busage limit has been reached\b/i, kind: "exhausted" },
  { re: /\bRate limit reached\b/i, kind: "throttled" },
];

const AGY_PATTERNS = [
  { re: /^\[?API Error:.*\bRESOURCE_EXHAUSTED\b/, kind: "exhausted", marker: true },
  { re: /^\[?API Error:.*\bYou have exhausted your capacity\b/i, kind: "exhausted", marker: true },
  { re: /^\[?API Error:.*\bquota exceeded\b/i, kind: "exhausted", marker: true },
  { re: /\bRESOURCE_EXHAUSTED\b/, kind: "exhausted" },
  { re: /\bYou have exhausted your (?:capacity|quota)\b/i, kind: "exhausted" },
  { re: /\bquota exceeded\b/i, kind: "exhausted" },
];

const PATTERNS = {
  claude: CLAUDE_PATTERNS,
  codex: CODEX_PATTERNS,
  agy: AGY_PATTERNS,
  gemini: AGY_PATTERNS,
};
const ALL_PATTERNS = [...CLAUDE_PATTERNS, ...CODEX_PATTERNS, ...AGY_PATTERNS];

/** Leading TUI decoration the CLIs put in front of their own messages. */
const LEADING_GLYPHS = /^[\s ⎿●■□▪◆◇✕✗✘×⚠❗!›»>❯✦✧·•∙⏺⎯─╰╭│┃]+/u;
/** Error label prefixes allowed in front of a phrase (e.g. "stream error: ..."). */
const LABEL_PREFIX = /^(?:[A-Za-z][A-Za-z ]{0,58}:\s*|\[\s*)?$/;

/**
 * Strip leading TUI glyphs/whitespace. Note `|`, `+`, `-` and digits are kept:
 * they indicate a diff/editor gutter and must cause rejection.
 * @param {string} line
 */
function stripGlyphs(line) {
  // The box-drawing border "│" is a TUI frame; a plain ASCII "|" is a gutter.
  return line.replace(LEADING_GLYPHS, "");
}

/**
 * Does the line (or the part leading up to the phrase) look like code, a diff,
 * an editor gutter or quoted prose?
 * @param {string} raw original line
 * @param {string} body glyph-stripped line
 * @param {number} start phrase start index in body
 * @param {number} end phrase end index in body
 */
function looksLikeCode(raw, body, start, end) {
  const trimmedRaw = raw.replace(/^[\s ]+/, "");
  // Diff / editor gutters: "123 ", "+", "-", "|", "@@".
  if (/^\d+[\s:|]/.test(trimmedRaw) || /^[+\-|@]/.test(trimmedRaw)) return true;
  if (/^\d+[\s:|]/.test(body) || /^[+\-|@]/.test(body)) return true;
  const head = body.slice(0, end);
  if (/[=({]|\/\/|#|`/.test(head)) return true;
  if (/[={}]/.test(body.slice(end).replace(/\(https?:\/\/[^)\s]*\)/g, ""))) return true;
  const before = body.slice(0, start);
  const after = body.slice(end);
  if (/["'`‘“]\s*$/.test(before) || /^\s*["'`’”]/.test(after)) return true;
  // The phrase must open the message (optionally after a short "label:" prefix).
  if (!LABEL_PREFIX.test(before)) return true;
  return false;
}

/**
 * @param {string} body
 * @param {string} raw
 * @param {Array<{re: RegExp, kind: string, marker?: boolean}>} patterns
 */
function matchLine(raw, body, patterns) {
  for (const p of patterns) {
    const m = p.re.exec(body);
    if (!m) continue;
    if (p.marker) {
      if (/^[+\-|@]/.test(raw.replace(/^[\s ]+/, "")) || /^\d+[\s:|]/.test(raw.trim())) continue;
      return p;
    }
    if (looksLikeCode(raw, body, m.index, m.index + m[0].length)) continue;
    return p;
  }
  return null;
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/**
 * Parse an hour/minute/meridiem triple; returns null for impossible times.
 * @param {string} hStr
 * @param {string|undefined} mStr
 * @param {string|undefined} mer
 */
function toHourMinute(hStr, mStr, mer) {
  let h = Number(hStr);
  const m = mStr ? Number(mStr) : 0;
  if (!Number.isFinite(h) || !Number.isFinite(m) || m > 59) return null;
  if (mer) {
    const pm = /^p/i.test(mer);
    if (h < 1 || h > 12) return null;
    if (h === 12) h = pm ? 12 : 0;
    else if (pm) h += 12;
  } else if (h > 23) {
    return null;
  }
  return { h, m };
}

/**
 * Absolute local time for "h:m" (optionally on a weekday) at or after `now`.
 * If the time already passed today, roll to tomorrow (or next week for weekdays).
 */
function nextLocal(now, h, m, weekday) {
  const d = new Date(now);
  d.setHours(h, m, 0, 0);
  if (weekday != null) {
    let delta = (weekday - d.getDay() + 7) % 7;
    if (delta === 0 && d.getTime() <= now) delta = 7;
    d.setDate(d.getDate() + delta);
    return d.getTime();
  }
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

const DURATION_UNIT = "(days?|d|hours?|hrs?|h|minutes?|mins?|m(?!s)|seconds?|secs?|s)";
const DURATION_PART = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*${DURATION_UNIT}(?![a-z])`, "gi");
const DURATION_LEAD = new RegExp(
  `\\b(?:try again in|retry in|retry after|resets? in|reset after|resets? after|available (?:again )?in|wait)\\s+` +
    `((?:\\d+(?:\\.\\d+)?\\s*${DURATION_UNIT}(?![a-z])(?:\\s*(?:,|and)?\\s*)?)+)`,
  "i",
);

/**
 * Parse a usage-limit reset hint into absolute epoch ms.
 * Supports: "resets 3pm", "resets at 15:00", "reset at 3:30 PM (Europe/London)",
 * "resets Mon 9am", "try again in 2h 13m", "try again in 2 days 3 hours",
 * "Try again at 3:45 PM", and Claude's legacy "usage limit reached|<epoch>".
 * The time is interpreted in local time; a timezone suffix is ignored.
 * @param {string} text
 * @param {number} [now]
 * @returns {number|null}
 */
export function parseResetTime(text, now = Date.now()) {
  if (!text) return null;
  const s = String(text);

  const epoch = /limit reached\s*\|\s*(\d{10,13})\b/i.exec(s);
  if (epoch) {
    const n = Number(epoch[1]);
    return epoch[1].length >= 13 ? n : n * 1000;
  }

  const dur = DURATION_LEAD.exec(s);
  if (dur) {
    let ms = 0;
    DURATION_PART.lastIndex = 0;
    let part;
    while ((part = DURATION_PART.exec(dur[1]))) {
      const v = Number(part[1]);
      const u = part[2].toLowerCase();
      if (u.startsWith("d")) ms += v * DAY;
      else if (u.startsWith("h")) ms += v * HOUR;
      else if (u.startsWith("m")) ms += v * MINUTE;
      else ms += v * 1000;
    }
    if (ms > 0) return Math.round(now + ms);
  }

  const at = /\b(?:resets?|try again|available(?: again)?)(?:\s+at|\s+on)?\s+(?:(sun|mon|tue|wed|thu|fri|sat)[a-z]*\.?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?(?![\d:])/i.exec(
    s,
  );
  if (at) {
    if (!at[3] && !at[4]) return null; // bare number ("resets 5") is ambiguous
    const hm = toHourMinute(at[2], at[3], at[4]);
    if (!hm) return null;
    const wd = at[1] ? WEEKDAYS.indexOf(at[1].slice(0, 3).toLowerCase()) : null;
    return nextLocal(now, hm.h, hm.m, wd);
  }
  return null;
}

/**
 * Detect that an agent CLI hit a usage/quota limit from visible screen text.
 * @param {string} harness
 * @param {string} screenText
 * @param {number} [now]
 * @returns {null | { harness: string, kind: "exhausted"|"throttled", resetAt: number|null, line: string }}
 */
export function detectUsageLimit(harness, screenText, now = Date.now()) {
  if (!screenText) return null;
  const h = normalizeHarness(harness);
  const patterns = PATTERNS[h] || ALL_PATTERNS;
  const lines = String(screenText)
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .slice(-SCAN_LINES);

  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i];
    const body = stripGlyphs(raw).trimEnd();
    const hit = matchLine(raw, body, patterns);
    if (!hit) continue;
    let resetAt = parseResetTime(body, now);
    // The reset hint is sometimes printed on the following line(s).
    for (let j = i + 1; resetAt == null && j < Math.min(lines.length, i + 3); j++) {
      resetAt = parseResetTime(stripGlyphs(lines[j]), now);
    }
    let kind = hit.kind;
    if (kind === "exhausted" && /\bper minute\b|\bper[- ]min\b|\brequests per\b/i.test(body)) kind = "throttled";
    return { harness: h, kind, resetAt, line: body.trim() };
  }
  return null;
}

/**
 * Book of exhausted harnesses. Plain object; snapshot() is JSON-serializable.
 * @param {any} [initial] optional snapshot to restore from
 */
export function createLimitBook(initial) {
  /** @type {Record<string, {kind: string, resetAt: number|null, until: number, line: string, markedAt: number}>} */
  let entries = {};

  const book = {
    /**
     * Record a limit hit. `info` is a detectUsageLimit() result (or similar).
     * @param {string} harness
     * @param {{kind?: string, resetAt?: number|null, line?: string}} [info]
     * @param {number} [now]
     */
    mark(harness, info, now = Date.now()) {
      const h = normalizeHarness(harness);
      if (!h) return;
      const resetAt = info && Number.isFinite(info.resetAt) ? Number(info.resetAt) : null;
      entries[h] = {
        kind: (info && info.kind) || "exhausted",
        resetAt,
        until: resetAt != null ? resetAt : now + DEFAULT_EXHAUSTED_MS,
        line: (info && typeof info.line === "string" && info.line) || "",
        markedAt: now,
      };
    },
    /** True until resetAt (or 60 minutes after marking when no reset time). */
    isExhausted(harness, now = Date.now()) {
      const e = entries[normalizeHarness(harness)];
      return !!e && now < e.until;
    },
    /** Entry for a harness, or null. */
    get(harness) {
      const e = entries[normalizeHarness(harness)];
      return e ? { ...e } : null;
    },
    clear(harness) {
      delete entries[normalizeHarness(harness)];
    },
    /** Drop expired entries. */
    prune(now = Date.now()) {
      for (const k of Object.keys(entries)) if (!(now < entries[k].until)) delete entries[k];
    },
    snapshot() {
      const out = {};
      for (const [k, e] of Object.entries(entries)) out[k] = { ...e };
      return { version: 1, entries: out };
    },
    /** Replace this book's state from a snapshot. Invalid input yields an empty book. */
    restore(obj) {
      entries = {};
      const src = obj && typeof obj === "object" ? (obj.entries && typeof obj.entries === "object" ? obj.entries : obj) : {};
      for (const [k, e] of Object.entries(src)) {
        if (!e || typeof e !== "object" || !Number.isFinite(e.until)) continue;
        entries[normalizeHarness(k)] = {
          kind: e.kind === "throttled" ? "throttled" : "exhausted",
          resetAt: Number.isFinite(e.resetAt) ? e.resetAt : null,
          until: e.until,
          line: typeof e.line === "string" ? e.line : "",
          markedAt: Number.isFinite(e.markedAt) ? e.markedAt : 0,
        };
      }
      return book;
    },
  };
  if (initial) book.restore(initial);
  return book;
}

/** Static-like restore: createLimitBook.restore(snapshot) -> new book. */
createLimitBook.restore = function restore(obj) {
  return createLimitBook().restore(obj);
};

/**
 * Pick the harness to fall back to: first of fallbackList, then the run's
 * workers order, that is neither the preferred harness nor exhausted.
 * @param {string} preferred
 * @param {Array<string|object>} [fallbackList]
 * @param {Array<string|object>} [workers]
 * @param {ReturnType<typeof createLimitBook>} [book]
 * @param {number} [now]
 * @returns {string|null}
 */
export function pickFallback(preferred, fallbackList, workers, book, now = Date.now()) {
  const pref = normalizeHarness(preferred);
  const candidates = [...(Array.isArray(fallbackList) ? fallbackList : []), ...(Array.isArray(workers) ? workers : [])];
  const seen = new Set();
  for (const c of candidates) {
    const h = normalizeHarness(c);
    if (!h || h === pref || seen.has(h)) continue;
    seen.add(h);
    if (book && typeof book.isExhausted === "function" && book.isExhausted(h, now)) continue;
    return h;
  }
  return null;
}
