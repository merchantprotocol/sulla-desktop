# Shared workspaces (core)

A workspace belongs to a **repo**, not an agent: one long-lived container per
repo, one main checkout, one install, and one git worktree per branch an
agent works on. This folder holds the core classes only; the launcher,
`spawn_agent` and the agent-definition schema wire them in later stories.

| Class | Job |
|---|---|
| `SharedWorkspaceServices` | Composition root: builds every class below around one shared reset gate. |
| `SharedWorkspaceLayout` | Every name, label, path and lock for a repo, derived only from `owner/name`. |
| `SharedWorkspaceRegistry` | `ensure(repo)` → `{ containerName, checkoutPath, storeVolume, repo }`. |
| `SharedPackageStore` | The shared package-cache volume, install/test locking, disk floor, node_modules sharing. |
| `BranchWriterLeases` | One writer per branch: compare-and-swap lease files, stale when the job is gone. |
| `BranchWorktreeManager` | `attach`, `attachReadOnly`, `detach`, `restore`, local-state reports. |
| `WorkspaceReset` | Dump and rebuild a repo's workspace without losing local work. |
| `WorkspaceIsolationPolicy` | `launch override ?? agent definition runSandboxed ?? false` → `shared` or `sandboxed`. |
| `GuestRuntimeWorkspaceCommands` | Adapter over the existing `runGuest` (`sulla-runtime exec --`) helper. |
| `WorkspaceContainerShell`, `GuestWorkspaceLock`, `WorkspaceConcurrency` | `docker exec` scripts with positional args, guest `flock` wrapping, in-process single-flight/serial queue/reset gate. |

## Lifecycle

1. **Ensure** (`SharedWorkspaceRegistry.ensure`). Fast path: one guest call
   checks the container runs, the checkout exists and the install marker
   matches the lockfiles; then the workspace is returned (W2, no clone, no
   install). Otherwise: guest dirs, VM git mirror refresh (`GitMirrorCache`,
   token-free), store volume, container create/start, first clone, install.
   The container runs `sleep infinity` under `--init`, **no restart policy**;
   after a VM restart the next ensure starts it again.
2. **Clone**: `git clone --shared` from the VM mirror (bind-mounted read-only
   at `/opt/sulla/git-cache`), so objects are borrowed through alternates
   (mirrors are never pruned). `origin` points at GitHub for pushes; remote
   `mirror` fetches into `refs/remotes/origin/*` with no credentials in the
   workspace. The main checkout is detached so every branch is free.
3. **Attach** (`BranchWorktreeManager.attach(workspace, branch, jobId)`):
   take the writer lease, refresh the mirror, `git worktree add` at
   `<root>/wt/<branch-slug>` (existing local branch, else tracked from
   origin, else new from `base`/origin's default), then symlink node_modules.
   Managers use `attachReadOnly` (W5): the writer's own worktree if there is
   one (tests see uncommitted work, no push), else a detached `wt-ro/` tree
   at the pushed branch. No lease.
4. **Detach** (`detach(jobId)`): for each lease the job holds, remove the
   worktree (`worktree remove --force` + `prune`) only when clean and pushed,
   or when `force`. Otherwise keep it and report `unpushedCommits`/`dirty`.
   The branch ref is never deleted. The lease is released either way.
5. **Reset** (`WorkspaceReset.reset(repo)`): see failure modes.

## Paths, names and locks (W8: shared and sandboxed side by side)

Shared and sandboxed (per-agent) runs on the same repo never share a name,
label, path, lock or writable checkout:

| | Shared workspace | Per-agent sandbox (today) |
|---|---|---|
| Container | `sulla-ws-<owner>--<repo>` | `sulla-agent-<job>-<task>` |
| `com.sulla.workload` | `shared-workspace` | `agent` |
| `com.sulla.workspace-mode` | `shared-v1` (+ `com.sulla.workspace-repo=<owner/repo>`) | `container-local-v1` |
| Guest dir | `/mnt/data/sulla/runtime/shared-workspaces/<owner>--<repo>/` | `/mnt/data/sulla/runtime/agents/…` or container-local |
| Locks | `<root>/.sulla/*.lock` | `.storage-cleanup-claims/` |

Every per-agent pruner/reconciler selects `com.sulla.workload=agent` and/or
the `sulla-agent-` name prefix, so none of them can reap a shared workspace,
and nothing here touches `sulla-agent-*`. The git mirror is read-only to
both. The one thing both modes may share is the package store volume
`sulla-shared-pkg-store-v1`: npm's cache is concurrency-safe, yarn v1 is
serialized with `--mutex file:<store>/.yarn-mutex`, and a sandbox installs
into its own node_modules.

Inside `<root>`: `main/` (checkout), `main.tmp/` (clone in progress),
`wt/<slug>/` (writer worktrees), `wt-ro/<slug>/` (reader worktrees),
`.sulla/` (leases, locks, install marker, git `HOME`, `rescue/`). The root is
bind-mounted at the **same path** inside the container, because git worktree
metadata stores absolute paths. Branch slugs are readable plus an 8-char hash,
so `feature/a` and `feature-a` never collide.

Locks are kernel `flock`s held by the guest process that wraps one command
(`flock -w <s> -E 75 <lockfile> docker exec …`). A Sulla crash, a lost exec
channel or a VM stop releases them; there is never a lock file to go stale.

| Lock | Held by | Mode |
|---|---|---|
| `ensure.lock` | container create/start, first clone | exclusive |
| `git.lock` | `worktree add/remove/prune`, read-only refresh | exclusive |
| `leases.lock` | lease compare-and-swap | exclusive |
| `packages.lock` | install: exclusive; test/run (`runShared`): shared | both |
| `packages-gate.lock` | installer holds it exclusively while waiting; readers pass it briefly | anti-starvation |

In-process, `ensure` is single-flighted per repo, and lease decisions are
serialized per repo+branch.

## Disk budget per agent (W3)

- **node_modules**: 0. A worktree's `node_modules` (root and each workspace
  package, depth ≤ 4) are symlinks into the main checkout's single install.
  `node_modules` (no slash) is added to the shared `info/exclude`, because a
  `node_modules/` gitignore rule does not match a symlink. A branch that
  changes dependencies runs `SharedPackageStore.install(workspace,
  worktreePath)`: the symlinks are replaced by a real install for that
  worktree only, so the main install other agents use is never rewritten.
- **git objects**: ~0. Worktrees share the main checkout's object store,
  which borrows the mirror's.
- **source files**: the size of the working tree. Small repos fit in 50 MB;
  `sulla-desktop` is ~119 MB (62 MB `pkg/`, 37 MB `resources/`). To meet W3
  there, pass `attach(..., { sparse: ['pkg/sulla-desktop/agent', …] })`
  (cone sparse checkout). Agents on the **same** branch share one worktree.
- **Package caches**: one shared volume for all repos.

## Failure modes

- **Two agents, same branch**: the second writer gets `BranchWriterBusyError`
  naming the holder; it may `attachReadOnly`. A lease of a dead job (per the
  injected `isJobAlive`) is taken over; a live one never is.
- **Package install while 20 agents run tests**: tests hold `packages.lock`
  shared; the install takes the gate, waits for them, then runs exclusively;
  new test runs wait behind the gate. Timeouts surface as
  `WorkspaceLockTimeoutError`, never as a half-written node_modules.
- **Workspace disk full**: installs refuse with `WorkspaceInstallPausedError`
  when the workspace disk or Docker's has < 5 GB free. Any other guest
  `ENOSPC` surfaces as the existing `GuestDiskFullError`.
- **Sulla killed mid-commit**: the flocks die with their processes. On the
  next writer attach (only once no live writer holds the lease) an
  `index.lock`/`HEAD.lock` older than a minute is removed. A worktree left
  half-created by a crash during `worktree add` is unlocked, pruned and
  rebuilt; a killed clone leaves only `main.tmp/`, discarded next ensure.
- **150 agents joining within 10 s**: one in-flight ensure per repo per
  process, plus `ensure.lock` and re-checks inside it across processes:
  exactly one container, one clone, one install (the install re-checks its
  marker under the exclusive lock).
- **Dump a workspace while agents are attached** (`WorkspaceReset`): new
  ensures/attaches wait on the gate. Every worktree's branch is recorded;
  local-only work is saved to `.sulla/rescue/<timestamp>/` (a `git bundle` of
  unpushed commits, a binary patch of uncommitted changes, a tarball of
  untracked files) and reported. Then the container is removed (the store
  volume is kept), `main/`, `wt/`, `wt-ro/` and the install marker are
  deleted, the workspace is re-ensured, and every branch on origin is
  re-attached at the same path (W4). Leases are kept, so attached agents
  find their branch where it was; their in-flight commands fail when the
  container goes. If the old workspace cannot even be inspected, the whole
  checkout and worktrees are moved into `rescue/` instead of deleted (run
  `git worktree repair` there to use them).

## Known limits

- Push detection reads the VM mirror, which `GitMirrorCache` refreshes at most
  every 15 minutes; a just-pushed branch can read as "unpushed". That errs on
  the safe side (kept, bundled), never on losing work.
- `flock -E 75` reports a lock timeout; a wrapped command that itself exits 75
  would be reported as a timeout too.
- The reset gate is in-process; a second Sulla process is protected by the
  guest locks, not by the gate.
- Sparse paths are not re-applied on reset.
