// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * The shell program that saves a stopped container's checkout from the VM.
 * Arguments: $1 overlay UpperDir, $2 container WorkingDir, $3 wip tag (hash
 * prefix), $4 short timestamp, $5 WIP commit message. The GitHub token (or an
 * empty line) arrives on stdin so it never appears in argv or the process list.
 *
 * Output, one tab-separated line per repo (paths are container paths):
 *   N rel branch head dirty unpushed   state before the attempt (always first)
 *   S rel remoteUrl branch head wipCommit originalBranch   saved + verified
 *   K rel reason                        nothing to save (empty repo)
 *   F rel reason                        could not save; the caller removes nothing
 * The program never force-pushes and always exits 0; the caller reads the lines.
 */
export class AgentWorkspaceSaveGitScript {
  static readonly SOURCE = [
    'set -u',
    'IFS= read -r GH_PAT || true',
    'export GH_PAT="${GH_PAT:-}" GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0',
    'upper=$1; wd=$2; tag=$3; ts=$4; msg=$5',
    'helper=\'!f(){ test "$1" = get && printf "username=x-access-token\\npassword=%s\\n" "$GH_PAT"; }; f\'',
    'g() { git -c safe.directory="*" -c core.fsmonitor=false -c core.hooksPath=/dev/null "$@"; }',
    'ga() { if [ -n "$GH_PAT" ]; then g -c credential.helper= -c credential.helper="$helper" "$@"; else g -c credential.helper= "$@"; fi; }',
    'one() { printf "%s" "$1" | tr "\\t\\n" "  " | cut -c1-300; }',
    'for root in "$upper$wd" "$upper/tmp" "$upper/root" "$upper/home"; do',
    '  [ -d "$root" ] || continue',
    '  find "$root" -xdev -maxdepth 5 -name node_modules -prune -o -name .git -print -prune 2>/dev/null',
    'done | sort -u | while IFS= read -r marker; do',
    '  d=$(dirname "$marker"); rel=${d#"$upper"}; [ -n "$rel" ] || rel=/',
    '  cd "$d" 2>/dev/null || { printf "F\\t%s\\tcannot enter the checkout\\n" "$rel"; continue; }',
    '  branch=$(g symbolic-ref --quiet --short HEAD 2>/dev/null || true); orig=$branch',
    '  head=$(g rev-parse --verify --quiet HEAD 2>/dev/null || true)',
    '  if st=$(g status --porcelain 2>/dev/null); then dirty=$(printf "%s" "$st" | grep -c . || true); else dirty=-1; fi',
    '  if [ -z "$head" ]; then unpushed=0; else unpushed=$(g rev-list --count HEAD --not --remotes 2>/dev/null) || unpushed=-1; fi',
    '  printf "N\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$rel" "$branch" "$head" "$dirty" "$unpushed"',
    '  if [ "$dirty" = -1 ]; then printf "F\\t%s\\tgit status failed\\n" "$rel"; continue; fi',
    '  if [ -z "$head" ] && [ "$dirty" = 0 ]; then printf "K\\t%s\\tempty repository\\n" "$rel"; continue; fi',
    '  url=$(g remote get-url origin 2>/dev/null) || { printf "F\\t%s\\tno origin remote\\n" "$rel"; continue; }',
    '  case "$url" in git@github.com:*) push_url="https://github.com/${url#git@github.com:}" ;; *) push_url=$url ;; esac',
    '  default=$(ga ls-remote --symref "$push_url" HEAD 2>/dev/null | sed -n "s|^ref: refs/heads/\\([^[:space:]]*\\)[[:space:]]*HEAD\\$|\\1|p")',
    '  case "$branch" in ""|main|master|"$default") branch="sulla/wip/$tag-$ts" ;; esac',
    '  if [ "$branch" != "$orig" ]; then g switch -q -c "$branch" 2>/dev/null || g checkout -q -b "$branch" 2>/dev/null || { printf "F\\t%s\\tcould not create %s\\n" "$rel" "$branch"; continue; }; fi',
    '  wip=""',
    '  if [ "$dirty" != 0 ]; then',
    '    name=$(g config user.name 2>/dev/null || echo Sulla); email=$(g config user.email 2>/dev/null || echo sulla@users.noreply.github.com)',
    '    if ! g add -A >/dev/null 2>&1 || ! g -c user.name="$name" -c user.email="$email" commit -q --no-verify -m "$msg" >/dev/null 2>&1; then printf "F\\t%s\\tWIP commit failed\\n" "$rel"; continue; fi',
    '    wip=$(g rev-parse HEAD)',
    '  fi',
    '  head=$(g rev-parse --verify HEAD)',
    '  if ! out=$(ga push --porcelain "$push_url" "HEAD:refs/heads/$branch" 2>&1); then',
    '    if printf "%s" "$out" | grep -Eq "rejected|non-fast-forward|fetch first|stale info"; then',
    '      safe=$(printf "%s" "${orig:-$tag}" | tr -c "A-Za-z0-9._-" "-"); branch="sulla/wip/$safe-$ts"',
    '      if ! out=$(ga push --porcelain "$push_url" "HEAD:refs/heads/$branch" 2>&1); then printf "F\\t%s\\tpush conflict and the WIP branch push failed: %s\\n" "$rel" "$(one "$out")"; continue; fi',
    '    else printf "F\\t%s\\tpush failed: %s\\n" "$rel" "$(one "$out")"; continue; fi',
    '  fi',
    '  remote=$(ga ls-remote "$push_url" "refs/heads/$branch" 2>/dev/null | cut -f1)',
    '  if [ "$remote" != "$head" ]; then printf "F\\t%s\\tremote %s is %s, expected %s\\n" "$rel" "$branch" "${remote:-missing}" "$head"; continue; fi',
    '  [ "$branch" = "$orig" ] && orig=""',
    '  printf "S\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$rel" "$url" "$branch" "$head" "$wip" "$orig"',
    'done',
  ].join('\n');
}
