// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DependencyReclaimShellScript } from './DependencyReclaimShellScript';

/**
 * The shell programs that save a stopped container's checkout.
 *
 * Trust split (review MUST-FIX 1): the VM side runs as root and NEVER runs git
 * against the agent's checkout. It only uses find/stat/mktemp/mv/sha256sum.
 * Every git command that reads the agent-controlled repo (.git/config,
 * .gitattributes filters, hooks, gpg.program ...) runs in a throwaway sandbox
 * container started from the agent container's own image, as the .git owner's
 * uid, with every capability dropped and no-new-privileges (see
 * AgentWorkspaceSaveSandbox). The GitHub token only ever enters the PUSH
 * sandbox, on stdin, and is only offered to https://github.com from a fresh
 * bare repo whose config Sulla wrote.
 *
 * All programs print tab-separated lines and exit 0; the caller reads the lines.
 */
export class AgentWorkspaceSaveGitScript {
  /** Only paths that are unambiguously disposable caches are skipped outside a repository. */
  private static readonly CACHE_DIRECTORY_FIND_PREDICATE = [
    '-type d \\(',
    "-name 'node_modules' -o -name '.pnpm-store' -o -name '.cache' -o",
    "\\( \\( -name 'venv' -o -name '.venv' \\) -exec test -f '{}/pyvenv.cfg' \\; \\)",
    '\\)',
  ].join(' ');

  private static readonly HEAVY_PATH_CASE_PATTERN = DependencyReclaimShellScript.HEAVY_NAMES
    .map(name => `*/${ name }/*`)
    .join('|');

  private static readonly SECRET_FILE_CASE_PATTERN = [
    '.env*', '*.pem', 'id_rsa*', 'id_ed25519*', '*.key', '.npmrc', '.netrc', '.git-credentials', '.pypirc',
    'credentials', '*credentials*', '*.p12', '*.pfx', '*.jks', '*.keystore', '*.tfvars', '*secret*', '*token*',
    'service-account*.json', '.dockercfg',
  ].join('|');

  private static readonly SECRET_CONTENT_PATTERN = 'PRIVATE KEY-----|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|xox[baprs]-|sk-[A-Za-z0-9]{20,}|_authToken';

  /** A newline in a NUL-delimited Git path list cannot be represented by the line protocol. */
  private static readonly NUL_PATH_HELPER = [
    'has_newline_path() {',
    '  n=$(LC_ALL=C tr -cd "\\012" < "$1" 2>/dev/null | wc -c | tr -d " ") || return 2',
    '  case "$n" in \'\'|*[!0-9]*) return 2 ;; esac',
    '  [ "$n" -gt 0 ]',
    '}',
  ];

  /** Shared by the commit and push sandboxes so staged and historical blobs use the same name policy. */
  private static readonly SECRET_PATH_SCAN = [
    'is_secret_path() {',
    '  secretPath=$(printf "%s" "$1" | tr "[:upper:]" "[:lower:]")',
    '  case "$secretPath" in .env*|*/.env*|.docker/config.json|*/.docker/config.json) return 0 ;; esac',
    '  secretBase=${secretPath##*/}',
    `  case "$secretBase" in ${ AgentWorkspaceSaveGitScript.SECRET_FILE_CASE_PATTERN }) return 0 ;; esac`,
    '  return 1',
    '}',
  ];

  /**
   * Sandbox prelude: drop any GIT_* the image set, ignore system/global config
   * and every hook, fsmonitor and signing hook a repo config could name.
   */
  private static readonly SANDBOX_PRELUDE = [
    'set -u',
    'for v in $(env | sed -n "s/^\\(GIT_[A-Za-z0-9_]*\\)=.*/\\1/p"); do unset "$v"; done',
    'export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 HOME=/tmp',
    'one() { printf "%s" "$1" | tr "\\t\\n" "  " | cut -c1-300; }',
    'command -v git >/dev/null 2>&1 || { printf "F\\tgit is not installed in the agent image\\n"; exit 0; }',
  ];

  /**
   * VM side, root, no git. $1 overlay UpperDir, $2 container WorkingDir.
   *   R rel uid:gid   one repo (.git dir or gitdir file), anywhere in the layer
   *   F rel reason    a .git the save refuses (symlink, unparseable path)
   *   L paths         non-repository data under WorkingDir (always a hard failure)
   *   D bytes         only when no repo was found: bytes outside known dependency/cache dirs
   * No depth limit: the whole layer is searched (MUST-FIX 3).
   */
  static readonly DISCOVER = [
    'set -u',
    'upper=$1; workingDir=$2',
    'nl="$(printf "\\n_")"; nl=${nl%_}; tab="$(printf "\\t")"',
    'list=$(mktemp) || { printf "F\\t/\\tcould not create a temp file\\n"; exit 0; }',
    `find "$upper" -xdev \\( -path "$upper/proc" -o -path "$upper/sys" -o -path "$upper/dev" -o \\( ${ AgentWorkspaceSaveGitScript.CACHE_DIRECTORY_FIND_PREDICATE } \\) \\) -prune -o -name .git -print -prune 2>/dev/null > "$list"`,
    'repos="$list.repos"; candidates="$list.candidates"; loose="$list.loose"; : > "$repos"; : > "$loose"',
    'found=0',
    'while IFS= read -r m; do',
    '  found=1',
    '  d=${m%/.git}; rel=${d#"$upper"}; [ -n "$rel" ] || rel=/',
    '  case "$rel" in *"$tab"*|*/../*|*/..) printf "F\\t%s\\tunsupported characters in the repo path\\n" "$(printf "%s" "$rel" | tr "\\t" " ")"; continue ;; esac',
    '  if [ -L "$m" ]; then printf "F\\t%s\\t.git is a symlink; refusing to follow it\\n" "$rel"; continue; fi',
    '  own=$(stat -c %u:%g "$m" 2>/dev/null) || { printf "F\\t%s\\tcannot read the checkout owner\\n" "$rel"; continue; }',
    '  printf "R\\t%s\\t%s\\n" "$rel" "$own"',
    '  printf "%s\\n" "$d" >> "$repos"',
    'done < "$list"',
    // A path holding a newline splits into lines that do not end in /.git: fail closed.
    'if grep -qv "/\\.git\\$" "$list"; then printf "F\\t/\\ta .git path contains a newline\\n"; fi',
    'rm -f "$list"',
    // The container WorkingDir maps directly below the overlay UpperDir. Any
    // non-repository file or non-empty directory there is work, not a size allowance.
    'case "$workingDir" in /*) ;; *) workingDir=/ ;; esac',
    'working="$upper$workingDir"; [ -n "$workingDir" ] || working="$upper"',
    'if [ -d "$working" ]; then',
    `  find "$working" -xdev -mindepth 1 \\( -path "$upper/proc" -o -path "$upper/sys" -o -path "$upper/dev" -o \\( ${ AgentWorkspaceSaveGitScript.CACHE_DIRECTORY_FIND_PREDICATE } \\) \\) -prune -o \\( -type f -o \\( -type d ! -empty \\) \\) -print 2>/dev/null > "$candidates" || printf "F\\t%s\\tcould not scan the container WorkingDir\\n" "$workingDir"`,
    '  while IFS= read -r p; do',
    '    inRepo=0',
    '    while IFS= read -r d; do case "$p/" in "$d/"*) inRepo=1; break ;; esac; done < "$repos"',
    '    [ "$inRepo" = 0 ] || continue',
    '    containsRepo=0',
    '    if [ -d "$p" ]; then while IFS= read -r d; do case "$d/" in "$p/"*) containsRepo=1; break ;; esac; done < "$repos"; fi',
    '    [ "$containsRepo" = 0 ] || continue',
    '    printf "%s\\n" "${p#"$working"/}" >> "$loose"',
    '  done < "$candidates"',
    '  looseCount=$(wc -l < "$loose" | tr -d " ")',
    '  if [ "${looseCount:-0}" -gt 0 ]; then samples=$(awk "NR <= 8 { printf \\"%s%s\\", sep, \\$0; sep=\\", \\" } NR == 9 { exit }" "$loose"); printf "L\\t%s\\n" "$(printf "loose-files: %s" "$samples" | tr "\\t\\n" "  " | cut -c1-900)"; fi',
    'fi',
    'if [ "$found" = 0 ]; then',
    '  bytes=$(find "$upper" -xdev \\( -path "$upper/proc" -o -path "$upper/sys" -o -path "$upper/dev" -o -path "$upper/var/cache" -o -path "$upper/var/lib/apt" -o -path "$upper/var/log" \\',
    "    -o -path \"*/go/pkg\" -o -name node_modules -o -name .cache -o -name .npm -o -name .pnpm-store -o -name .yarn -o \\( -type d \\( -name .venv -o -name venv \\) -exec test -f '{}/pyvenv.cfg' \\; \\) \\",
    '    -o -name __pycache__ -o -name .gradle -o -name .m2 -o -name .cargo -o -name .rustup -o -name .bun \\) -prune -o -type f -exec stat -c %s {} + 2>/dev/null | awk "{s+=\\$1} END {printf \\"%.0f\\", s}")',
    '  printf "D\\t%s\\n" "${bytes:-0}"',
    'fi',
    'rm -f "$repos" "$candidates" "$loose"',
  ].join('\n');

  /**
   * Step A, in the commit sandbox (no network, no token, owner uid, upper
   * mounted read-write). $1 repo dir, $2 wip ref name (refs/sulla/wip/<tag>-<ts>),
   * $3 commit message, $4 stale-lock age in minutes, $5 untracked-file size cap.
   * Builds the WIP commit with a temp index and commit-tree: HEAD, the real
   * index and the working branch are never touched.
   *   N branch head dirty unpushed   state before the attempt
   *   X path reason                  file/path left out of the WIP commit
   *   W note
   *   C originUrl branch head wip    WIP commit stored under $2 (wip = head when clean)
   *   K reason | F reason
   */
  static readonly COMMIT = [
    ...AgentWorkspaceSaveGitScript.SANDBOX_PRELUDE,
    ...AgentWorkspaceSaveGitScript.NUL_PATH_HELPER,
    ...AgentWorkspaceSaveGitScript.SECRET_PATH_SCAN,
    'repo=$1; ref=$2; msg=$3; stale=$4; cap=$5; tab="$(printf "\\t")"',
    'fail() { printf "F\\t%s\\n" "$1"; exit 0; }',
    'assert_no_newline() { has_newline_path "$1"; rc=$?; [ "$rc" -ne 2 ] || fail "could not inspect a Git path list"; [ "$rc" -eq 0 ] && fail "a listed path contains a newline"; return 0; }',
    'g() { git -c safe.directory="*" -c core.hooksPath=/dev/null -c core.fsmonitor=false -c commit.gpgSign=false -c core.untrackedCache=false "$@"; }',
    'cd "$repo" 2>/dev/null || fail "cannot enter the checkout"',
    'gd=$(g rev-parse --absolute-git-dir 2>/dev/null) || fail "not a readable git repository"',
    // Only lock files under refs this saver owns, and only when older than a save can run.
    'if [ -d "$gd/refs/sulla/wip" ]; then find "$gd/refs/sulla/wip" -type f -name "*.lock" -mmin +"$stale" -exec rm -f {} + 2>/dev/null; fi',
    'if [ -e "$gd/index.lock" ]; then printf "W\\tindex.lock present and not created by this saver; left alone\\n"; fi',
    'branch=$(g symbolic-ref --quiet --short HEAD 2>/dev/null || true)',
    'head=$(g rev-parse --verify --quiet HEAD 2>/dev/null || true)',
    'if st=$(g status --porcelain --untracked-files=all 2>/dev/null); then dirty=$(printf "%s" "$st" | grep -c . || true); else dirty=-1; fi',
    'if [ -z "$head" ]; then unpushed=0; else unpushed=$(g rev-list --count HEAD --not --remotes 2>/dev/null) || unpushed=-1; fi',
    'printf "N\\t%s\\t%s\\t%s\\t%s\\n" "$branch" "$head" "$dirty" "$unpushed"',
    '[ "$dirty" != -1 ] || fail "git status failed"',
    'work=$(mktemp -d) || fail "could not create a temp dir"',
    'trap \'rm -rf "$work"\' EXIT',
    'pf=$work/pathspec; printf ".\\0" > "$pf"',
    'reported=$work/reported; : > "$reported"',
    'is_heavy_path() { f=${1%/}; case "/$f/" in ' + AgentWorkspaceSaveGitScript.HEAVY_PATH_CASE_PATTERN + ') return 0 ;; esac; return 1; }',
    'secret_content() {',
    '  [ -f "$1" ] && [ ! -L "$1" ] || return 1',
    '  size=$(stat -c %s -- "$1" 2>/dev/null) || return 2',
    '  [ "$size" -le "$cap" ] || return 2',
    `  grep -aEq '${ AgentWorkspaceSaveGitScript.SECRET_CONTENT_PATTERN }' -- "$1" 2>/dev/null; rc=$?; [ "$rc" -ne 2 ] || return 2; return "$rc"`,
    '}',
    'report_excluded() {',
    '  f=$1; why=$2',
    '  grep -Fqx -- "$f" "$reported" 2>/dev/null && return 0',
    '  printf "%s\\n" "$f" >> "$reported"',
    '  printf "X\\t%s\\t%s\\n" "$(one "$f")" "$why"',
    '  [ "$why" = ignored ] || printf ":(exclude,literal)%s\\0" "$f" >> "$pf"',
    '}',
    // A staged blob and its worktree path must describe the same work. In particular,
    // a staged addition removed from disk must never be silently absent from the WIP.
    'g diff --name-only --no-ext-diff --no-textconv -z > "$work/worktree-diff.nul" 2>/dev/null || fail "could not enumerate worktree changes against the index"',
    'g diff --cached --name-only --no-ext-diff --no-textconv -z > "$work/staged-diff.nul" 2>/dev/null || fail "could not enumerate staged changes"',
    'assert_no_newline "$work/worktree-diff.nul"',
    'assert_no_newline "$work/staged-diff.nul"',
    'g diff --cached --name-only --diff-filter=A --no-ext-diff --no-textconv -z > "$work/staged-additions.nul" 2>/dev/null || fail "could not enumerate staged additions"',
    'assert_no_newline "$work/staged-additions.nul"',
    'tr "\\0" "\\n" < "$work/staged-additions.nul" > "$work/staged-additions"',
    'while IFS= read -r f; do [ -n "$f" ] || continue; [ -e "$f" ] || [ -L "$f" ] || fail "a staged addition is missing from the worktree"; done < "$work/staged-additions"',
    'tr "\\0" "\\n" < "$work/worktree-diff.nul" | LC_ALL=C sort -u > "$work/worktree-diff"',
    'tr "\\0" "\\n" < "$work/staged-diff.nul" | LC_ALL=C sort -u > "$work/staged-diff"',
    'if comm -12 "$work/worktree-diff" "$work/staged-diff" | grep -q .; then fail "a staged path differs between the index and worktree"; fi',
    'g ls-files --others --exclude-standard -z > "$work/untracked.nul" 2>/dev/null || fail "could not enumerate untracked files"',
    'assert_no_newline "$work/untracked.nul"',
    'tr "\\0" "\\n" < "$work/untracked.nul" > "$work/untracked"',
    // Scan unstaged tracked files directly and staged paths separately. The union
    // covers both sides of the index without relying on a worktree-vs-HEAD diff.
    'if [ -n "$head" ]; then g ls-files --modified -z > "$work/modified.nul" 2>/dev/null || fail "could not enumerate modified files"; g diff --cached --name-only --diff-filter=ACMR -z "$head" -- >> "$work/modified.nul" 2>/dev/null || fail "could not enumerate staged files"; else g ls-files --cached -z > "$work/modified.nul" 2>/dev/null || fail "could not enumerate staged files"; fi',
    'assert_no_newline "$work/modified.nul"',
    'tr "\\0" "\\n" < "$work/modified.nul" > "$work/modified"',
    'g ls-files --others --ignored --exclude-standard --directory -z > "$work/ignored.nul" 2>/dev/null || fail "could not enumerate ignored files"',
    'assert_no_newline "$work/ignored.nul"',
    'tr "\\0" "\\n" < "$work/ignored.nul" > "$work/ignored"',
    'while IFS= read -r f; do',
    '  [ -n "$f" ] || continue',
    '  why=""',
    '  if is_secret_path "$f"; then why="secret-like"',
    '  elif [ -f "$f" ] && [ ! -L "$f" ]; then',
    '    size=$(stat -c %s -- "$f" 2>/dev/null) || fail "could not inspect an untracked file"',
    '    secret_content "$f"; rc=$?; [ "$rc" -ne 2 ] || fail "could not scan an untracked file for secret-like content"',
    '    if [ "$rc" -eq 0 ]; then why="secret-like"; elif [ "$size" -gt "$cap" ]; then why="larger than $cap bytes"; fi',
    '  fi',
    '  [ -n "$why" ] && report_excluded "$f" "$why"',
    'done < "$work/untracked"',
    'while IFS= read -r f; do',
    '  [ -n "$f" ] || continue',
    '  why=""',
    '  if is_secret_path "$f"; then why="secret-like"',
    '  else secret_content "$f"; rc=$?; [ "$rc" -ne 2 ] || fail "could not scan a modified file for secret-like content"; [ "$rc" -eq 0 ] && why="secret-like"; fi',
    '  [ -n "$why" ] && report_excluded "$f" "$why"',
    'done < "$work/modified"',
    // Ignored files are never staged, but remain unsaved work; directory mode
    // collapses large ignored trees and keeps the heavy-name filter cheap.
    'while IFS= read -r f; do',
    '  [ -n "$f" ] || continue; f=${f%/}; is_heavy_path "$f" && continue',
    '  report_excluded "$f" "ignored"',
    'done < "$work/ignored"',
    'export GIT_INDEX_FILE="$work/index"',
    'if [ -n "$head" ]; then g read-tree "$head" 2>/dev/null || fail "could not read HEAD into a temp index"; fi',
    'g add -A --pathspec-from-file="$pf" --pathspec-file-nul >/dev/null 2>&1 || fail "WIP staging failed"',
    'tree=$(g write-tree 2>/dev/null) || fail "WIP tree could not be written"',
    'unset GIT_INDEX_FILE',
    'if [ -n "$head" ] && [ "$tree" = "$(g rev-parse "$head^{tree}" 2>/dev/null)" ]; then',
    '  wip=$head',
    'elif [ -z "$head" ] && [ "$tree" = "$(g hash-object -t tree /dev/null 2>/dev/null)" ]; then',
    '  printf "K\\tempty repository\\n"; exit 0',
    'else',
    '  name=$(g config user.name 2>/dev/null || echo Sulla); email=$(g config user.email 2>/dev/null || echo sulla@users.noreply.github.com)',
    '  export GIT_AUTHOR_NAME="$name" GIT_AUTHOR_EMAIL="$email" GIT_COMMITTER_NAME="$name" GIT_COMMITTER_EMAIL="$email"',
    '  if [ -n "$head" ]; then wip=$(g commit-tree --no-gpg-sign "$tree" -p "$head" -m "$msg" 2>/dev/null) || fail "WIP commit failed"',
    '  else wip=$(g commit-tree --no-gpg-sign "$tree" -m "$msg" 2>/dev/null) || fail "WIP commit failed"; fi',
    'fi',
    'g update-ref "$ref" "$wip" 2>/dev/null || fail "could not store the WIP commit under $ref"',
    'g for-each-ref --format="%(refname:short)%09%(objectname)" refs/heads > "$work/branches" 2>/dev/null || fail "could not enumerate local branches"',
    'stashes=$work/stashes; : > "$stashes"',
    'if g show-ref --verify --quiet refs/stash; then g log -g --format=%H refs/stash > "$stashes" 2>/dev/null || fail "could not enumerate stash reflog entries"; fi',
    'stashCount=$(wc -l < "$stashes" | tr -d " ")',
    'while IFS="$tab" read -r name tip; do',
    '  [ -n "$name" ] && [ -n "$tip" ] || continue',
    '  if g merge-base --is-ancestor "$tip" "$wip" >/dev/null 2>&1; then continue; else rc=$?; [ "$rc" -eq 1 ] || fail "could not determine whether a local branch is covered by the WIP commit"; fi',
    '  [ "$name" != stash ] || [ "${stashCount:-0}" -eq 0 ] || fail "local branch stash conflicts with saved stash entries"',
    '  branchRef="${ref}-branches/$name"',
    '  g update-ref "$branchRef" "$tip" 2>/dev/null || fail "could not stage local branch $name for saving"',
    '  printf "B\\t%s\\t%s\\t%s\\n" "$branchRef" "$(one "$name")" "$tip"',
    'done < "$work/branches"',
    'stashIndex=0',
    'while IFS= read -r stashTip; do',
    '  [ -n "$stashTip" ] || continue',
    '  stashRef="${ref}-stash/$stashIndex"',
    '  g update-ref "$stashRef" "$stashTip" 2>/dev/null || fail "could not stage stash reflog entry $stashIndex for saving"',
    '  printf "T\\t%s\\t%s\\t%s\\n" "$stashRef" "stash/$stashIndex" "$stashTip"',
    '  stashIndex=$((stashIndex + 1))',
    'done < "$stashes"',
    'url=$(g config --get remote.origin.url 2>/dev/null || true)',
    'rm -rf "$work"',
    'printf "C\\t%s\\t%s\\t%s\\t%s\\n" "$(one "$url")" "$branch" "$head" "$wip"',
  ].join('\n');

  /**
   * Step B, in the push sandbox (network, owner uid, upper read-only, token on
   * stdin). $1 repo dir, $2 wip ref, $3 expected sha, $4 https://github.com/o/r.git,
   * $5 target branch, $6 original branch plus the scan cap (colon-separated), $7 clean-head flag.
   * A fresh bare repo fetches explicit source refs and verified GitHub heads/tags;
   * every commit being published is scanned before it is pushed.
   *   S branch   verified on the remote
   *   P reason   push impossible
   */
  static readonly PUSH = [
    ...AgentWorkspaceSaveGitScript.SANDBOX_PRELUDE,
    ...AgentWorkspaceSaveGitScript.NUL_PATH_HELPER,
    ...AgentWorkspaceSaveGitScript.SECRET_PATH_SCAN,
    'IFS= read -r tok || true; exec </dev/null',
    'repo=$1; ref=$2; sha=$3; url=$4; target=$5; origAndCap=$6; clean=$7; orig=${origAndCap%%:*}; cap=${origAndCap#*:}',
    'impossible() { printf "P\\t%s\\n" "$(one "$1")"; exit 0; }',
    'assert_no_newline() { has_newline_path "$1"; rc=$?; [ "$rc" -ne 2 ] || impossible "fail-closed: could not inspect Git path names"; [ "$rc" -eq 0 ] && impossible "fail-closed: a Git path contains a newline"; return 0; }',
    'case "$url" in https://github.com/*) ;; *) impossible "refusing a non-github.com push URL" ;; esac',
    'case "$cap" in \'\'|*[!0-9]*) impossible "fail-closed: invalid secret scan cap" ;; esac',
    'work=$(mktemp -d) || impossible "could not create a temp dir"; bare=$work/save.git',
    'trap \'rm -rf "$work"\' EXIT',
    'git init -q --bare "$bare" >/dev/null 2>&1 || impossible "could not create a clean push repository"',
    'G() { git --git-dir="$bare" -c core.hooksPath=/dev/null -c protocol.allow=never -c protocol.file.allow=always -c protocol.https.allow=always -c credential.helper= -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 "$@"; }',
    'G fetch -q --no-tags --no-recurse-submodules "file://$repo" "$ref:refs/heads/sulla-save" >/dev/null 2>&1 || impossible "could not read the WIP commit from the checkout"',
    '[ "$(G rev-parse --verify --quiet refs/heads/sulla-save)" = "$sha" ] || impossible "the WIP ref changed during the save"',
    'localTagHints=$work/local-tag-hints; G ls-remote --tags "file://$repo" > "$localTagHints" 2>/dev/null || impossible "fail-closed: could not inspect local tags"',
    'if grep -q "refs/tags/" "$localTagHints"; then G fetch -q --no-tags --no-recurse-submodules "file://$repo" "+refs/tags/*:refs/agent-local-tags/*" >/dev/null 2>&1 || impossible "fail-closed: could not fetch local tags"; fi',
    // Nothing agent-controlled runs from here on; only now is the token visible to git.
    'export SULLA_GH_TOKEN="$tok"',
    'A() { if [ -n "$SULLA_GH_TOKEN" ]; then G -c credential.https://github.com.helper="!f(){ test \\"\\$1\\" = get && printf \\"username=x-access-token\\\\npassword=%s\\\\n\\" \\"\\$SULLA_GH_TOKEN\\"; }; f" "$@"; else G "$@"; fi; }',
    'remoteHeads=$work/remote-heads; A ls-remote --heads "$url" > "$remoteHeads" 2>/dev/null || impossible "fail-closed: could not verify GitHub heads for the secret scan"',
    'remoteTags=$work/remote-tags; A ls-remote --tags "$url" > "$remoteTags" 2>/dev/null || impossible "fail-closed: could not verify GitHub tags for the secret scan"',
    'remoteList=$work/remote-refs; cat "$remoteHeads" "$remoteTags" > "$remoteList" || impossible "fail-closed: could not record verified GitHub refs"',
    'if [ -s "$remoteHeads" ]; then A fetch -q --no-tags --no-recurse-submodules "$url" "+refs/heads/*:refs/remotes/github/*" >/dev/null 2>&1 || impossible "fail-closed: could not fetch verified GitHub heads for the secret scan"; fi',
    'if [ -s "$remoteTags" ]; then A fetch -q --no-tags --no-recurse-submodules "$url" "+refs/tags/*:refs/remotes/github-tags/*" >/dev/null 2>&1 || impossible "fail-closed: could not fetch verified GitHub tags for the secret scan"; fi',
    'while IFS="$(printf "\\t")" read -r remoteSha remoteRef; do',
    '  [ -n "$remoteRef" ] || continue',
    '  case "$remoteRef" in refs/heads/*) remoteName=${remoteRef#refs/heads/}; fetchedRef=refs/remotes/github/$remoteName ;; *) impossible "fail-closed: malformed GitHub head ref" ;; esac',
    '  fetchedSha=$(G rev-parse --verify --quiet "$fetchedRef" 2>/dev/null || true)',
    '  [ "$fetchedSha" = "$remoteSha" ] || impossible "fail-closed: GitHub head changed while verifying the secret scan"',
    'done < "$remoteHeads"',
    'while IFS="$(printf "\\t")" read -r remoteSha remoteRef; do',
    '  [ -n "$remoteRef" ] || continue',
    '  case "$remoteRef" in *"^{}") continue ;; refs/tags/*) remoteName=${remoteRef#refs/tags/}; fetchedRef=refs/remotes/github-tags/$remoteName ;; *) impossible "fail-closed: malformed GitHub tag ref" ;; esac',
    '  fetchedSha=$(G rev-parse --verify --quiet "$fetchedRef" 2>/dev/null || true)',
    '  [ "$fetchedSha" = "$remoteSha" ] || impossible "fail-closed: GitHub tag changed while verifying the secret scan"',
    'done < "$remoteTags"',
    'localTags=$work/local-tags; G for-each-ref --format="%(refname)%09%(objectname)" refs/agent-local-tags > "$localTags" 2>/dev/null || impossible "fail-closed: could not inspect local tags"',
    'while IFS="$(printf "\\t")" read -r localRef tagSha; do',
    '  [ -n "$localRef" ] || continue',
    '  tagName=${localRef#refs/agent-local-tags/}; [ "$tagName" != "$localRef" ] || impossible "fail-closed: malformed local tag ref"',
    '  remoteTag=$(G rev-parse --verify --quiet "refs/remotes/github-tags/$tagName" 2>/dev/null || true)',
    '  [ "$remoteTag" = "$tagSha" ] || impossible "fail-closed: local tag $tagName is not verified on GitHub origin"',
    'done < "$localTags"',
    'remoteTips=$work/remote-tips; G for-each-ref --format="%(refname)" refs/remotes/github refs/remotes/github-tags > "$remoteTips" 2>/dev/null || impossible "fail-closed: could not enumerate verified GitHub refs"',
    'commits=$work/commits',
    'if [ -s "$remoteTips" ]; then',
    '  set --',
    '  while IFS= read -r remoteTip; do case "$remoteTip" in refs/remotes/github/*|refs/remotes/github-tags/*) set -- "$@" "$remoteTip" ;; *) impossible "fail-closed: malformed verified GitHub ref" ;; esac; done < "$remoteTips"',
    '  G rev-list "$sha" --not "$@" > "$commits" 2>/dev/null || impossible "fail-closed: could not inspect commits being published"',
    'else G rev-list "$sha" > "$commits" 2>/dev/null || impossible "fail-closed: could not inspect commits being published"; fi',
    'while IFS= read -r commit; do',
    '  [ -n "$commit" ] || continue',
    '  changed=$work/changed.nul; G diff-tree --no-commit-id --name-only --no-renames -r --root --diff-filter=ACMT -m -z "$commit" > "$changed" 2>/dev/null || impossible "fail-closed: could not enumerate committed paths"',
    '  assert_no_newline "$changed"',
    '  tr "\\0" "\\n" < "$changed" > "$work/changed"',
    '  while IFS= read -r f; do',
    '    [ -n "$f" ] || continue',
    '    is_secret_path "$f" && impossible "secret-like: an unpublished commit contains a credential-named path ($(one "$f"))"',
    '    object="$commit:$f"; objectType=$(G cat-file -t "$object" 2>/dev/null) || impossible "fail-closed: could not inspect a changed blob"',
    '    [ "$objectType" = blob ] || continue',
    '    size=$(G cat-file -s "$object" 2>/dev/null) || impossible "fail-closed: could not size a changed blob"',
    '    case "$size" in \'\'|*[!0-9]*) impossible "fail-closed: invalid changed blob size" ;; esac',
    '    [ "$size" -le "$cap" ] || impossible "fail-closed: committed blob exceeds the $cap-byte secret scan cap"',
    '    G cat-file -p "$object" > "$work/blob" 2>/dev/null || impossible "fail-closed: could not read a changed blob"',
    `    grep -aEq '${ AgentWorkspaceSaveGitScript.SECRET_CONTENT_PATTERN }' -- "$work/blob" 2>/dev/null; rc=$?; [ "$rc" -ne 2 ] || impossible "fail-closed: content scan failed"; [ "$rc" -eq 0 ] && impossible "secret-like: an unpublished commit contains credential-like content in $(one "$f")"`,
    '  done < "$work/changed"',
    'done < "$commits"',
    'hit=',
    'if [ "$clean" = 1 ]; then',
    '  hit=$(awk -v s="$sha" -v b="refs/heads/$orig" "\\$1 == s && \\$2 == b { print \\$2; exit }" "$remoteList")',
    '  [ -n "$hit" ] || hit=$(awk -v s="$sha" "\\$1 == s && \\$2 ~ /^refs\\/heads\\// { print \\$2; exit }" "$remoteList")',
    'elif [ "$orig" = __local_branch_extra__ ]; then',
    '  hit=$(awk -v s="$sha" "\\$1 == s && substr(\\$2, length(\\$2) - 2) != \\"^{}\\" { print \\$2; exit }" "$remoteList")',
    'fi',
    'if [ -n "$hit" ]; then case "$hit" in refs/heads/*) hit=${hit#refs/heads/} ;; refs/tags/*) hit=tags/${hit#refs/tags/} ;; esac; printf "S\\t%s\\n" "$hit"; rm -rf "$work"; exit 0; fi',
    'out=$(A push --porcelain "$url" "refs/heads/sulla-save:refs/heads/$target" 2>&1) || { rm -rf "$work"; impossible "push failed: $out"; }',
    'remote=$(A ls-remote "$url" "refs/heads/$target" 2>/dev/null | cut -f1)',
    'rm -rf "$work"',
    '[ "$remote" = "$sha" ] || impossible "remote $target is ${remote:-missing}, expected $sha"',
    'printf "S\\t%s\\n" "$target"',
  ].join('\n');

  /**
   * Step C, in the bundle sandbox (no network, owner uid, upper read-only,
   * one staging dir read-write). $1 repo dir, $2 wip ref, $3 output file,
   * $4 byte cap, $5 branch name the WIP gets inside the bundle. Every local
   * branch, the WIP commit, and every stash reflog entry are written from a fresh bare repo.
   *   B ok | F reason
   */
  static readonly BUNDLE = [
    ...AgentWorkspaceSaveGitScript.SANDBOX_PRELUDE,
    'repo=$1; ref=$2; out=$3; max=$4; name=$5',
    'fail() { printf "F\\t%s\\n" "$1"; rm -f "$out.tmp" "$out.rc"; exit 0; }',
    'work=$(mktemp -d) || fail "could not create a temp dir"; bare=$work/bundle.git',
    'trap \'rm -rf "$work"\' EXIT',
    'git init -q --bare "$bare" >/dev/null 2>&1 || fail "could not create a clean bundle repository"',
    'G() { git --git-dir="$bare" -c core.hooksPath=/dev/null -c protocol.allow=never -c protocol.file.allow=always "$@"; }',
    'g() { git -C "$repo" -c safe.directory="*" -c core.hooksPath=/dev/null -c core.fsmonitor=false -c commit.gpgSign=false -c core.untrackedCache=false "$@"; }',
    'G fetch -q --no-tags --no-recurse-submodules "file://$repo" "+refs/heads/*:refs/heads/*" "$ref:refs/heads/$name" >/dev/null 2>&1 || fail "could not read the checkout into the bundle repository"',
    'stashRefs=$work/stash-refs; g for-each-ref --format="%(refname)" "${ref}-stash/" > "$stashRefs" 2>/dev/null || fail "could not enumerate staged stash entries"',
    'while IFS= read -r stashRef; do',
    '  [ -n "$stashRef" ] || continue',
    '  stashIndex=${stashRef#${ref}-stash/}; [ "$stashIndex" != "$stashRef" ] || fail "could not identify a staged stash entry"',
    '  G fetch -q --no-tags --no-recurse-submodules "file://$repo" "$stashRef:refs/heads/sulla-saved-stash/$stashIndex" >/dev/null 2>&1 || fail "could not include stash entry $stashIndex in the bundle"',
    'done < "$stashRefs"',
    '{ G bundle create - --all 2>/dev/null; echo $? > "$out.rc"; } | head -c $((max + 1)) > "$out.tmp" 2>/dev/null',
    'rc=$(cat "$out.rc" 2>/dev/null || echo 1); rm -f "$out.rc"',
    'bytes=$(stat -c %s "$out.tmp" 2>/dev/null || echo 0)',
    '[ "$bytes" -le "$max" ] || fail "bundle is over the $max-byte cap"',
    '{ [ "$rc" = 0 ] && [ "$bytes" != 0 ]; } || fail "bundle could not be written"',
    'G bundle verify -q "$out.tmp" >/dev/null 2>&1 || fail "bundle failed git bundle verify"',
    'mv -f "$out.tmp" "$out" || fail "bundle could not be moved into place"',
    'rm -rf "$work"',
    'printf "B\\tok\\n"',
  ].join('\n');

  /**
   * VM side, root. $1 staging root, $2 persistence hash. Creates a unique
   * per-run staging dir (SHOULD-FIX d) and prints its path.
   */
  static readonly STAGE_RUN = [
    'set -eu',
    'case "$1" in /*/agent-workspace-save-bundles) ;; *) exit 64 ;; esac',
    'mkdir -p -m 700 "$1"',
    'd=$(mktemp -d "$1/$2.XXXXXXXX")',
    'chmod 711 "$d"',
    'printf "%s\\n" "$d"',
  ].join('\n');

  /** VM side, root. $1 run dir, $2 slug, $3 uid:gid: one dir the bundle sandbox may write. */
  static readonly STAGE_REPO = [
    'set -eu',
    'case "$1" in /*/agent-workspace-save-bundles/?*) ;; *) exit 64 ;; esac',
    'mkdir -m 700 "$1/$2"',
    'chown "$3" "$1/$2"',
  ].join('\n');

  /**
   * VM side, root, after the bundle sandbox exited. $1 run dir, $2 slug.
   * Refuses anything but a regular file (the sandbox could have planted a
   * symlink), moves it out of the sandbox-writable dir and measures it.
   *   M path bytes sha256
   */
  static readonly MEASURE = [
    'set -eu',
    'case "$1" in /*/agent-workspace-save-bundles/?*) ;; *) exit 64 ;; esac',
    'f="$1/$2/$2.bundle"; out="$1/$2.bundle"',
    'if [ -L "$f" ] || [ ! -f "$f" ]; then printf "F\\tbundle is not a regular file\\n"; exit 0; fi',
    'mv -f "$f" "$out"',
    'printf "M\\t%s\\t%s\\t%s\\n" "$out" "$(stat -c %s "$out")" "$(sha256sum "$out" | cut -d" " -f1)"',
  ].join('\n');

  /** VM side, root: drop one run's staging dir. */
  static readonly DISCARD_RUN = 'case "$1" in /*/agent-workspace-save-bundles/?*) rm -rf -- "$1" ;; esac';
}
