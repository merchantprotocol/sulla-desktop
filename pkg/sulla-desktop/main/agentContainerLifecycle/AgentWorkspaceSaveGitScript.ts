// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * The shell program that saves a stopped container's checkout from the VM.
 * Arguments: $1 overlay UpperDir, $2 container WorkingDir, $3 wip tag (hash
 * prefix), $4 short timestamp, $5 WIP commit message, $6 bundle staging dir
 * in the VM ('' = never bundle), $7 bundle size cap in bytes. The GitHub token
 * (or an empty line) arrives on stdin so it never appears in argv or the
 * process list.
 *
 * Output, one tab-separated line per repo (paths are container paths):
 *   N rel branch head dirty unpushed   state before the attempt (always first)
 *   S rel remoteUrl branch head wipCommit originalBranch   saved + verified
 *   B rel remoteUrl branch head wipCommit originalBranch bundlePath bytes sha256 pushFailure
 *                                       push impossible; every local branch + the
 *                                       WIP commit written to a verified git bundle
 *   K rel reason                        nothing to save (empty repo)
 *   F rel reason                        could not save; the caller removes nothing
 * The program never force-pushes and always exits 0; the caller reads the lines.
 *
 * Git runs as root from the VM, so anything it writes into the checkout would
 * end up root-owned and break the agent's own git if the container is kept.
 * Each repo's .git owner is read before any git op; afterwards (success, F,
 * or an interrupting signal) .git and every file written during the attempt
 * are chowned back to it. A failed chown is an F line for that repo.
 */
export class AgentWorkspaceSaveGitScript {
  static readonly SOURCE = [
    'set -u',
    'IFS= read -r GH_PAT || true',
    'export GH_PAT="${GH_PAT:-}" GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0',
    'upper=$1; wd=$2; tag=$3; ts=$4; msg=$5; bdir=${6:-}; bmax=${7:-0}',
    'helper=\'!f(){ test "$1" = get && printf "username=x-access-token\\npassword=%s\\n" "$GH_PAT"; }; f\'',
    'g() { git -c safe.directory="*" -c core.fsmonitor=false -c core.hooksPath=/dev/null "$@"; }',
    'ga() { if [ -n "$GH_PAT" ]; then g -c credential.helper= -c credential.helper="$helper" -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 "$@"; else g -c credential.helper= -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 "$@"; fi; }',
    'one() { printf "%s" "$1" | tr "\\t\\n" "  " | cut -c1-300; }',
    'fail() { printf "F\\t%s\\t%s\\n" "$rel" "$1"; }',
    'cur=""; owner=""; stamp=""; list=""',
    // Give .git and every file written since the stamp back to the original owner.
    'own() {',
    '  [ -n "$cur" ] || return 0',
    '  rc=0',
    '  chown -R "$owner" "$cur/.git" 2>/dev/null || rc=1',
    '  if [ -n "$stamp" ]; then find "$cur" -xdev -name node_modules -prune -o -newer "$stamp" -exec chown -h "$owner" {} + 2>/dev/null || rc=1; fi',
    '  rm -f "$stamp"; cur=""; stamp=""',
    '  return $rc',
    '}',
    'trap \'own; rm -f "$list"; exit 143\' HUP INT TERM',
    // Push impossible: keep the work as a verified bundle (only when the caller allowed it).
    'bundle() {',
    '  [ -n "$bdir" ] || { fail "$1"; return; }',
    '  clean=$(printf "%s" "${rel#"$wd"}" | sed "s|^/*||" | tr -c "A-Za-z0-9._-" "-" | cut -c1-80)',
    '  slug="${clean:-root}-$(printf "%s" "$rel" | sha256sum | cut -c1-8)"',
    '  out="$bdir/$slug.bundle"; tmp="$out.tmp"; rm -f "$tmp" "$tmp.rc"',
    '  { g bundle create - --branches HEAD 2>/dev/null; echo $? > "$tmp.rc"; } | head -c $((bmax + 1)) > "$tmp" 2>/dev/null',
    '  brc=$(cat "$tmp.rc" 2>/dev/null || echo 1); rm -f "$tmp.rc"',
    '  bytes=$(stat -c %s "$tmp" 2>/dev/null || echo 0)',
    '  if [ "$bytes" -gt "$bmax" ]; then rm -f "$tmp"; fail "$1; bundle is over the $bmax-byte cap"; return; fi',
    '  if [ "$brc" != 0 ] || [ "$bytes" = 0 ]; then rm -f "$tmp"; fail "$1; bundle could not be written"; return; fi',
    '  if ! g bundle verify -q "$tmp" >/dev/null 2>&1; then rm -f "$tmp"; fail "$1; bundle failed git bundle verify"; return; fi',
    '  sum=$(sha256sum "$tmp" | cut -d" " -f1)',
    '  mv -f "$tmp" "$out" || { rm -f "$tmp"; fail "$1; bundle could not be moved into place"; return; }',
    '  [ "$lbranch" = "$orig" ] && orig=""',
    '  printf "B\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$rel" "$url" "$lbranch" "$head" "$wip" "$orig" "$out" "$bytes" "$sum" "$(one "$1")"',
    '}',
    'save_one() {',
    '  cd "$d" 2>/dev/null || { fail "cannot enter the checkout"; return; }',
    '  branch=$(g symbolic-ref --quiet --short HEAD 2>/dev/null || true); orig=$branch',
    '  head=$(g rev-parse --verify --quiet HEAD 2>/dev/null || true)',
    '  if st=$(g status --porcelain 2>/dev/null); then dirty=$(printf "%s" "$st" | grep -c . || true); else dirty=-1; fi',
    '  if [ -z "$head" ]; then unpushed=0; else unpushed=$(g rev-list --count HEAD --not --remotes 2>/dev/null) || unpushed=-1; fi',
    '  printf "N\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$rel" "$branch" "$head" "$dirty" "$unpushed"',
    '  if [ "$dirty" = -1 ]; then fail "git status failed"; return; fi',
    '  if [ -z "$head" ] && [ "$dirty" = 0 ]; then printf "K\\t%s\\tempty repository\\n" "$rel"; return; fi',
    '  url=$(g remote get-url origin 2>/dev/null) || url=""',
    '  if [ -z "$url" ] && [ -z "$bdir" ]; then fail "no origin remote"; return; fi',
    '  case "$url" in git@github.com:*) push_url="https://github.com/${url#git@github.com:}" ;; *) push_url=$url ;; esac',
    '  default=""; [ -z "$url" ] || default=$(ga ls-remote --symref "$push_url" HEAD 2>/dev/null | sed -n "s|^ref: refs/heads/\\([^[:space:]]*\\)[[:space:]]*HEAD\\$|\\1|p")',
    '  case "$branch" in ""|main|master|"$default") branch="sulla/wip/$tag-$ts" ;; esac',
    '  if [ "$branch" != "$orig" ]; then g switch -q -c "$branch" 2>/dev/null || g checkout -q -b "$branch" 2>/dev/null || { fail "could not create $branch"; return; }; fi',
    '  lbranch=$branch; wip=""',
    '  if [ "$dirty" != 0 ]; then',
    '    name=$(g config user.name 2>/dev/null || echo Sulla); email=$(g config user.email 2>/dev/null || echo sulla@users.noreply.github.com)',
    '    if ! g add -A >/dev/null 2>&1 || ! g -c user.name="$name" -c user.email="$email" commit -q --no-verify -m "$msg" >/dev/null 2>&1; then fail "WIP commit failed"; return; fi',
    '    wip=$(g rev-parse HEAD)',
    '  fi',
    '  head=$(g rev-parse --verify HEAD)',
    '  if [ -z "$url" ]; then bundle "no origin remote"; return; fi',
    '  if ! out=$(ga push --porcelain "$push_url" "HEAD:refs/heads/$branch" 2>&1); then',
    '    if printf "%s" "$out" | grep -Eq "rejected|non-fast-forward|fetch first|stale info"; then',
    '      safe=$(printf "%s" "${orig:-$tag}" | tr -c "A-Za-z0-9._-" "-"); branch="sulla/wip/$safe-$ts"',
    '      if ! out=$(ga push --porcelain "$push_url" "HEAD:refs/heads/$branch" 2>&1); then bundle "push conflict and the WIP branch push failed: $(one "$out")"; return; fi',
    '    else bundle "push failed: $(one "$out")"; return; fi',
    '  fi',
    '  remote=$(ga ls-remote "$push_url" "refs/heads/$branch" 2>/dev/null | cut -f1)',
    '  if [ "$remote" != "$head" ]; then bundle "remote $branch is ${remote:-missing}, expected $head"; return; fi',
    '  [ "$branch" = "$orig" ] && orig=""',
    '  printf "S\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$rel" "$url" "$branch" "$head" "$wip" "$orig"',
    '}',
    'list=$(mktemp) || { printf "F\\t/\\tcould not create a temp file\\n"; exit 0; }',
    'for root in "$upper$wd" "$upper/tmp" "$upper/root" "$upper/home"; do',
    '  [ -d "$root" ] || continue',
    '  find "$root" -xdev -maxdepth 5 -name node_modules -prune -o -name .git -print -prune 2>/dev/null',
    'done | sort -u > "$list"',
    'if [ -n "$bdir" ]; then',
    '  case "$bdir" in /*/agent-workspace-save-bundles/?*) rm -rf -- "$bdir"; mkdir -p -m 700 "$bdir" || bdir="" ;; *) bdir="" ;; esac',
    'fi',
    'while IFS= read -r marker; do',
    '  d=$(dirname "$marker"); rel=${d#"$upper"}; [ -n "$rel" ] || rel=/',
    '  owner=$(stat -c %u:%g "$marker" 2>/dev/null) || owner=""',
    '  if [ -z "$owner" ]; then fail "cannot read the checkout owner"; continue; fi',
    '  stamp=$(mktemp) || { fail "could not create an ownership stamp"; continue; }',
    '  cur=$d',
    '  save_one',
    '  cd / || true',
    '  if ! own; then fail "could not give the checkout back to its owner $owner"; fi',
    'done < "$list"',
    'rm -f "$list"',
  ].join('\n');
}
