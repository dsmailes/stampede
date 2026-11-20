// Run on the same machine as Git. Arguments are data, including for paths with spaces.
export const PREPARE_WORKTREE_ROOT = `
set -eu
device() {
  stat -c %d "$1" 2>/dev/null || stat -f %d "$1"
}
repo=$(cd -P "$1" && pwd -P)
parent=$(dirname "$repo")
git_device=$(device "$repo")
check_volume() {
  candidate_device=$(device "$1")
  if [ "$candidate_device" != "$git_device" ]; then
    printf 'Worktree path is on a different volume from the repository: %s\\n' "$1" >&2
    exit 1
  fi
}
check_directory() {
  if [ -L "$1" ] || [ ! -d "$1" ]; then
    printf 'Worktree path is not a regular directory: %s\\n' "$1" >&2
    exit 1
  fi
  check_volume "$1"
}
ensure_directory() {
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then
    mkdir "$1" 2>/dev/null || [ -d "$1" ]
  fi
  check_directory "$1"
}
check_volume "$parent"
root="$parent/.stampede-worktrees"
ensure_directory "$root"
root="$root/$(basename "$repo")"
ensure_directory "$root"
if [ ! -w "$root" ]; then
  printf 'Worktree directory is not writable: %s\\n' "$root" >&2
  exit 1
fi
cd -P "$root" && pwd -P
`;

export const CHECK_WORKTREE_TARGET = `
set -eu
device() {
  stat -c %d "$1" 2>/dev/null || stat -f %d "$1"
}
if [ -L "$2" ] || { [ -e "$2" ] && [ ! -d "$2" ]; }; then
  printf 'Worktree target is not a regular directory: %s\\n' "$2" >&2
  exit 1
fi
parent=$(dirname "$2")
repo_device=$(device "$1")
parent_device=$(device "$parent")
target_device=$parent_device
if [ -e "$2" ]; then target_device=$(device "$2"); fi
if [ "$repo_device" != "$parent_device" ] || [ "$repo_device" != "$target_device" ]; then
  printf 'Worktree target is on a different volume from the repository: %s\\n' "$2" >&2
  exit 1
fi
`;
