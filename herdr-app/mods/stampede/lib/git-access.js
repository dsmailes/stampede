/**
 * @fileoverview Detects git being refused file access ("Operation not permitted")
 * in a Leader or worker terminal.
 *
 * On macOS a long-running Herdr terminal holder can lose file access for git on
 * external volumes: git then fails with
 *   fatal: unable to access '.git/config': Operation not permitted
 * while other programs still read the same files, and git run through the core
 * (`hc exec git ...`) still works. Agents tend to misread this as their own
 * sandbox and stall. Stampede spots git's own error line and explains it.
 *
 * Pure logic, no imports (Herdr mod runtime constraint).
 */

/** How many trailing non-empty screen lines are inspected. */
export const GIT_ACCESS_SCAN_LINES = 40;

/** Leading TUI decoration the agent CLIs put in front of tool output. */
const LEADING_GLYPHS = /^[\s ⎿●■□▪◆◇✕✗✘×⚠❗!›»>❯✦✧·•∙⏺⎯─╰╭│┃]+/u;

/** git's own message: "<level>: <what>: Operation not permitted". */
const GIT_EPERM = /^(fatal|error|warning): (.+?): Operation not permitted\.?\s*$/i;

/** The quoted path in "unable to access '<path>'" / "could not open '<path>'". */
const QUOTED_PATH = /'([^']+)'|"([^"]+)"/;

/**
 * Find git's "Operation not permitted" error on a terminal screen.
 * The newest matching line wins. Diff/editor gutters, quoted prose and network
 * URLs are ignored.
 * @param {string} screenText
 * @returns {null | { line: string, path: string | null }}
 */
export function detectGitAccessDenied(screenText) {
  if (!screenText) return null;
  const lines = String(screenText)
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .slice(-GIT_ACCESS_SCAN_LINES);

  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i];
    const trimmedRaw = raw.replace(/^[\s ]+/, "");
    // Diff / editor gutters: "123 ", "+", "-", "|", "@@".
    if (/^\d+[\s:|]/.test(trimmedRaw) || /^[+\-|@]/.test(trimmedRaw)) continue;
    const body = raw.replace(LEADING_GLYPHS, "").trim();
    const m = GIT_EPERM.exec(body);
    if (!m) continue;
    const q = QUOTED_PATH.exec(m[2]);
    const path = q ? (q[1] ?? q[2]) : null;
    // A URL is a network failure, not file access.
    if (path && /^[a-z][a-z0-9+.-]*:\/\//i.test(path)) continue;
    return { line: body, path };
  }
  return null;
}

/**
 * The lasting fix, as steps. Opening a new tab does not help: new terminals join
 * the same holder, so the core must be stopped and started to get a fresh one.
 */
export const GIT_ACCESS_FIX_STEPS = [
  "Wait until the agents are idle.",
  "Run hc server stop, then hc server start (this ends every running terminal program).",
  "Press Relaunch all on the Stampede dashboard (or Relaunch on each unfinished task); it reuses each task's worktree.",
  "Start the Leader agent again in its Leader tab.",
];

/**
 * The notification for a detection.
 * @param {string} who e.g. "Task seeds (claude)" or "The Leader (codex)"
 * @param {string | null | undefined} folder the terminal's repository or worktree
 * @param {{ line: string, path: string | null }} info
 * @returns {{ title: string, body: string }}
 */
export function gitAccessNotice(who, folder, info) {
  const what = info.path ? `git was refused access to ${info.path}` : "git was refused file access";
  const via = folder ? `hc exec git -C ${folder} <command>` : "hc exec git -C <repo> <command>";
  return {
    title: "Stampede: git lost file access in a terminal",
    body:
      `${who}: ${what} (Operation not permitted). ` +
      `The Herdr terminal holder has lost disk access; this is not the agent's sandbox, and retrying will not help. ` +
      `For now, run git through the core: ${via}. ` +
      `A new tab will not help. To fix it: ` +
      GIT_ACCESS_FIX_STEPS.map((s, i) => `${i + 1}. ${s}`).join(" "),
  };
}
