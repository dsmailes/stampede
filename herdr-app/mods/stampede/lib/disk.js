const KIB_PER_GIB = 1024 ** 2;

export function diskPaths(repo, configured = "") {
  const extra = configured.split(/\r?\n/).map((path) => path.trim())
    .filter((path) => path.startsWith("/") && !path.includes("\0"));
  return [...new Set(["/", "/tmp", repo, ...extra.slice(0, 8)])];
}

// POSIX df -Pk puts Available in the fourth column and keeps each filesystem on one line.
export function diskCheck(path, result) {
  const row = result?.code === 0 ? result.stdout.trim().split(/\r?\n/).at(-1) : "";
  const columns = row.trim().split(/\s+/);
  const available = /^\d+$/.test(columns[3] ?? "") ? Number(columns[3]) : NaN;
  if (!Number.isSafeInteger(available)) return { hold: false, message: `${path}: free space unavailable` };
  const free = available / KIB_PER_GIB;
  if (free >= 25) return null;
  const label = columns.slice(5).join(" ") || path;
  return { hold: free < 15, message: `${label}: ${free.toFixed(1)} GiB free (checked ${path})` };
}
