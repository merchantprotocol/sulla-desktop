// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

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
   * VM side, root, no git. $1 overlay UpperDir, $2 data cap in bytes.
   *   R rel uid:gid   one repo (.git dir or gitdir file), anywhere in the layer
   *   F rel reason    a .git the save refuses (symlink, unparseable path)
   *   D bytes         only when no repo was found: bytes outside known dependency/cache dirs
   * No depth limit: the whole layer is searched (MUST-FIX 3).
   */
  static readonly DISCOVER = [
    'set -u',
    'upper=$1',
    'nl="$(printf "\\n_")"; nl=${nl%_}; tab="$(printf "\\t")"',
    'list=$(mktemp) || { printf "F\\t/\\tcould not create a temp file\\n"; exit 0; }',
    'find "$upper" -xdev \\( -path "$upper/proc" -o -path "$upper/sys" -o -path "$upper/dev" -o -name node_modules \\) -prune -o -name .git -print -prune 2>/dev/null > "$list"',
    'found=0',
    'while IFS= read -r m; do',
    '  found=1',
    '  d=${m%/.git}; rel=${d#"$upper"}; [ -n "$rel" ] || rel=/',
    '  case "$rel" in *"$tab"*|*/../*|*/..) printf "F\\t%s\\tunsupported characters in the repo path\\n" "$(printf "%s" "$rel" | tr "\\t" " ")"; continue ;; esac',
    '  if [ -L "$m" ]; then printf "F\\t%s\\t.git is a symlink; refusing to follow it\\n" "$rel"; continue; fi',
    '  own=$(stat -c %u:%g "$m" 2>/dev/null) || { printf "F\\t%s\\tcannot read the checkout owner\\n" "$rel"; continue; }',
    '  printf "R\\t%s\\t%s\\n" "$rel" "$own"',
    'done < "$list"',
    // A path holding a newline splits into lines that do not end in /.git: fail closed.
    'if grep -qv "/\\.git\\$" "$list"; then printf "F\\t/\\ta .git path contains a newline\\n"; fi',
    'rm -f "$list"',
    'if [ "$found" = 0 ]; then',
    '  bytes=$(find "$upper" -xdev \\( -path "$upper/proc" -o -path "$upper/sys" -o -path "$upper/dev" -o -path "$upper/var/cache" -o -path "$upper/var/lib/apt" -o -path "$upper/var/log" \\',
    '    -o -path "*/go/pkg" -o -name node_modules -o -name .cache -o -name .npm -o -name .pnpm-store -o -name .yarn -o -name .venv -o -name venv \\',
    '    -o -name __pycache__ -o -name .gradle -o -name .m2 -o -name .cargo -o -name .rustup -o -name .bun \\) -prune -o -type f -exec stat -c %s {} + 2>/dev/null | awk "{s+=\\$1} END {printf \\"%.0f\\", s}")',
    '  printf "D\\t%s\\n" "${bytes:-0}"',
    'fi',
  ].join('\n');

  /**
   * Step A, in the commit sandbox (no network, no token, owner uid, upper
   * mounted read-write). $1 repo dir, $2 wip ref name (refs/sulla/wip/<tag>-<ts>),
   * $3 commit message, $4 stale-lock age in minutes, $5 untracked-file size cap.
   * Builds the WIP commit with a temp index and commit-tree: HEAD, the real
   * index and the working branch are never touched.
   *   N branch head dirty unpushed   state before the attempt
   *   X path reason                  untracked file left out of the WIP commit
   *   W note
   *   C originUrl branch head wip    WIP commit stored under $2 (wip = head when clean)
   *   K reason | F reason
   */
  static readonly COMMIT = [
    ...AgentWorkspaceSaveGitScript.SANDBOX_PRELUDE,
    'repo=$1; ref=$2; msg=$3; stale=$4; cap=$5',
    'fail() { printf "F\\t%s\\n" "$1"; exit 0; }',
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
    'g ls-files --others --exclude-standard -z 2>/dev/null | tr "\\0" "\\n" > "$work/untracked" || true',
    'while IFS= read -r f; do',
    '  [ -n "$f" ] || continue',
    '  base=${f##*/}; why=""',
    '  case "$base" in .env*|*.pem|id_rsa*|id_ed25519*|*.key|*credentials*.json) why="secret-like" ;; esac',
    '  if [ -z "$why" ] && [ -f "$f" ] && [ ! -L "$f" ]; then size=$(stat -c %s -- "$f" 2>/dev/null || echo 0); [ "$size" -gt "$cap" ] && why="larger than $cap bytes"; fi',
    '  [ -n "$why" ] || continue',
    '  printf "X\\t%s\\t%s\\n" "$(one "$f")" "$why"',
    '  printf ":(exclude,literal)%s\\0" "$f" >> "$pf"',
    'done < "$work/untracked"',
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
    'url=$(g config --get remote.origin.url 2>/dev/null || true)',
    'rm -rf "$work"',
    'printf "C\\t%s\\t%s\\t%s\\t%s\\n" "$(one "$url")" "$branch" "$head" "$wip"',
  ].join('\n');

  /**
   * Step B, in the push sandbox (network, owner uid, upper read-only, token on
   * stdin). $1 repo dir, $2 wip ref, $3 expected sha, $4 https://github.com/o/r.git,
   * $5 target branch, $6 original branch, $7 1 when the tree was clean.
   * A FRESH bare repo with Sulla's own config fetches the WIP ref by file://
   * (upload-pack is git's designated safe path on untrusted repos) and pushes it.
   *   S branch   verified on the remote
   *   P reason   push impossible
   */
  static readonly PUSH = [
    ...AgentWorkspaceSaveGitScript.SANDBOX_PRELUDE,
    'IFS= read -r tok || true; exec </dev/null',
    'repo=$1; ref=$2; sha=$3; url=$4; target=$5; orig=$6; clean=$7',
    'impossible() { printf "P\\t%s\\n" "$(one "$1")"; exit 0; }',
    'case "$url" in https://github.com/*) ;; *) impossible "refusing a non-github.com push URL" ;; esac',
    'work=$(mktemp -d) || impossible "could not create a temp dir"; bare=$work/save.git',
    'trap \'rm -rf "$work"\' EXIT',
    'git init -q --bare "$bare" >/dev/null 2>&1 || impossible "could not create a clean push repository"',
    'G() { git --git-dir="$bare" -c core.hooksPath=/dev/null -c protocol.allow=never -c protocol.file.allow=always -c protocol.https.allow=always -c credential.helper= -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 "$@"; }',
    'G fetch -q --no-tags --no-recurse-submodules "file://$repo" "$ref:refs/heads/sulla-save" >/dev/null 2>&1 || impossible "could not read the WIP commit from the checkout"',
    '[ "$(G rev-parse --verify --quiet refs/heads/sulla-save)" = "$sha" ] || impossible "the WIP ref changed during the save"',
    // Nothing agent-controlled runs from here on; only now is the token visible to git.
    'export SULLA_GH_TOKEN="$tok"',
    'A() { if [ -n "$SULLA_GH_TOKEN" ]; then G -c credential.https://github.com.helper="!f(){ test \\"\\$1\\" = get && printf \\"username=x-access-token\\\\npassword=%s\\\\n\\" \\"\\$SULLA_GH_TOKEN\\"; }; f" "$@"; else G "$@"; fi; }',
    'if [ "$clean" = 1 ]; then',
    '  tips=$(A ls-remote --heads "$url" 2>/dev/null || true)',
    '  hit=$(printf "%s\\n" "$tips" | awk -v s="$sha" -v b="refs/heads/$orig" "\\$1==s && \\$2==b {print \\$2; exit}")',
    '  [ -n "$hit" ] || hit=$(printf "%s\\n" "$tips" | awk -v s="$sha" "\\$1==s {print \\$2; exit}")',
    '  if [ -n "$hit" ]; then printf "S\\t%s\\n" "${hit#refs/heads/}"; rm -rf "$work"; exit 0; fi',
    'fi',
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
   * branch plus the WIP commit, written from a fresh bare repo.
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
    'G fetch -q --no-tags --no-recurse-submodules "file://$repo" "+refs/heads/*:refs/heads/*" "$ref:refs/heads/$name" >/dev/null 2>&1 || fail "could not read the checkout into the bundle repository"',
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
