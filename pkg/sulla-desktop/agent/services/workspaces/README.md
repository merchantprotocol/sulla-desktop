# Shared workspaces (core)

A workspace belongs to a **repo**, not an agent: one long-lived container per
repo, one main checkout, one install, and one git worktree per branch an
agent works on. This folder holds the core classes; the launcher,
`spawn_agent` and the dormant-wake path wire them in (see Launcher wiring).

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
| `WorkspaceNeedPolicy` | Per launch: does this agent need a code workspace at all? → `none`, `shared(repo, branch?)` or `sandboxed`, plus the deciding `rule` and a `reason`. Composes `WorkspaceIsolationPolicy`. |
| `CodeAgentCatalog` | The one fallback list of code-agent slugs, used only when a definition gives no signal. |
| `GuestRuntimeWorkspaceCommands` | Adapter over the existing `runGuest` (`sulla-runtime exec --`) helper. |
| `SharedWorkspaceServicesFactory` | Builds the app's one `SharedWorkspaceServices` (and `BranchTestRunner`, `SharedWorkspaceLaunch`) lazily with production adapters; the `workspaces/*` tools and the launcher share it. |
| `SharedWorkspaceLaunch` (+ `SharedWorkspaceLaunchEligibility`, `SharedWorkspaceContainerCompatibility`) | The launcher's join/leave: eligibility → labelled image → ensure → container check (image label + session parent binds) → writer attach → session dirs, or a `sandboxed` fallback reason. Only `BranchWriterBusyError` fails a launch. |
| `LauncherWorkspaceContainerHooks` | The factory's default `extraCreateArgs`/`afterStart`: a lazy import of the launcher's `sharedWorkspaceContainerHooks`, so a workspace container gets the session parent binds whether a launch or a tool creates it. |
| `FallbackAgentImageProvider`, `PresentAgentImageProvider` | The tools' default image: the labelled, launcher-ensured image first, else the agent image already in the guest with no label requirement (tools never host a session CLI). |
| `BranchTestCommandPolicy` | Refuses run_branch_tests commands that write: installs (`npm`/`yarn`/`pnpm`/`bun` install/add/…, bare `yarn`/`pnpm`, `corepack`, `pip install`) and snapshot updates (`-u`, `--update`, `--updateSnapshot`). |
| `BranchTestRunner` | W5: `run({repo, branch, command})` refuses writing commands, holds a reset-gate read token for the whole run, attaches read-only, runs under `runShared`, returns exit code + bounded output tail, detaches. |
| `EnsuredAgentImageProvider` | The launcher-ensured agent image (pull/load/build), accepted only with label `com.sulla.agent.shared-workspace=1`; otherwise `SharedWorkspaceImageUnsupportedError` (caller falls back to sandboxed). `LauncherAgentImageEnsure` is the default ensure: a lazy import of the launcher's `ensureAgentImageForWorkspace` (S2-c). |
| `JobRegistryLiveness` | Writer-lease liveness from the agent job registry: holder `<jobId>#<taskIndex>` (bare job id = any task) is alive while `queued`/`running`/`parked`/`lost`; dead when terminal or missing; alive when the lookup throws. |
| `LaunchWorkspaceDecider` | Per launch: loads the agent definition and asks `WorkspaceNeedPolicy` with the **effective** run location. A definition that cannot be loaded decides `sandboxed`. |
| `SharedWorkspaceSession` (+ `SharedWorkspaceSessionId`, `SharedWorkspaceSessionRoots`, `SharedWorkspaceSessionEnvironment`, `SharedWorkspaceSessionDirectories`) | One agent's session in a workspace container: virtual pod id `sulla-wss-<jobId>-<taskIndex>`, lease holder `<jobId>#<taskIndex>`, home/tmp under `.sulla/agents/<sessionId>/`, secret dir `<sessionId>.<jti>`, provider-files prefix, and the per-exec env. |
| `WorkspaceDetachPolicy`, `SharedWorkspaceSessionRelease` | Close reason → `keep` (parked, idle, provider switch, container gone, failed resume: worktree + lease + home kept) or `detach` (everything else: `worktrees.detach(holderId)`, then the session home is removed). |
| `SharedWorkspaceContainerSpec`, `SharedWorkspaceResourceLimits` | Extra `docker create` args for a workspace: egress labels/env, `--add-host host.sulla.internal`, limits, the two read-only session parent binds, launcher binds. |
| `SharedWorkspaceSessionSweeper` | Removes secret/provider-file/home dirs of sessions whose holder is dead; every slow-path ensure, at most every 10 min on the fast path, never awaited by the ensure. |
| `SharedWorkspaceHolderEvidence` | Reads whether a task's own session (`<jobId>#<taskIndex>`) still holds the writer lease of its stored shared decision; lets an unpinned task whose `shared` pin write failed wake shared. Never throws (failure = no evidence). |
| `WorkspaceOriginRefresher` | One TTL'd (10 s), single-flighted mirror + workspace fetch per repo, outside `git.lock`. |
| `WorkspaceContainerShell`, `ContainerCommandDeadline`, `GuestWorkspaceLock`, `WorkspaceConcurrency` | `docker exec` scripts with positional args, in-container `timeout -k` deadline and `flock` wrapping, in-process single-flight/serial queue/reader-writer reset gate. |

## Lifecycle

1. **Ensure** (`SharedWorkspaceRegistry.ensure`). Fast path: one guest call
   checks the container runs, the checkout exists and the install marker
   matches the lockfiles; then the workspace is returned (W2, no clone, no
   install). Otherwise: guest dirs, VM git mirror refresh (`GitMirrorCache`,
   token-free), store volume, container create/start, first clone, install.
   Both paths then bring the main checkout to `origin/HEAD` (one TTL'd fetch;
   when origin moved, `checkout --detach origin/HEAD` under `git.lock` inside
   the packages locks, then an install if the lockfiles changed), so new
   worktrees never link to a stale install. An ensure holds a reset-gate
   read token.
   The container runs `sleep infinity` under `--init`, **no restart policy**;
   after a VM restart the next ensure starts it again.
2. **Clone**: `git clone --shared` from the VM mirror (bind-mounted read-only
   at `/opt/sulla/git-cache`), so objects are borrowed through alternates
   (mirrors are never pruned). `origin` points at GitHub for pushes; remote
   `mirror` fetches into `refs/remotes/origin/*` with no credentials in the
   workspace. The main checkout is detached so every branch is free.
3. **Attach** (`BranchWorktreeManager.attach(workspace, branch, jobId)`):
   take the writer lease, refresh origin refs (`WorkspaceOriginRefresher`,
   outside any lock), then under `git.lock` add the worktree without checkout;
   after its admin dir is resolved and prepared for the base owner, checkout
   and sparse-checkout commands run as that owner. Attach paths resolve the
   admin dir from the validated `.git` gitfile, never from the basename. An
   existing path with invalid metadata is preserved and fails closed. Add at
   `<root>/wt/<branch-slug>` (existing local branch, fast-forwarded first
   when origin is strictly ahead, left alone and reported `diverged` when
   both moved; else tracked from origin; else new from `base`/origin's
   default), then node_modules: symlinks into the main install when the
   worktree's lockfiles hash to the main install marker, otherwise the
   worktree gets its own install (`dependencies: 'installed'`). The result
   reports `originSync` and `dependencies`.
   Managers use `attachReadOnly` (W5): the writer's own worktree if there is
   one (tests see uncommitted work, no push), else a detached `wt-ro/` tree
   at the pushed branch. No lease.
4. **Detach** (`detach(jobId)`): for each lease the job holds, remove the
   worktree (`worktree remove --force` + `prune`) only when clean and pushed,
   or when `force`. Otherwise keep it and report `unpushedCommits`/`dirty`.
   Local state fails closed: only a path that does not exist is `missing`;
   any git error is `condition: 'unknown'`, which is kept like dirty work.
   The branch ref is never deleted. The lease is released either way.
   `detachReadOnly(attached)` removes a `wt-ro/` tree afterwards (never the writer's).
5. **Reset** (`WorkspaceReset.reset(repo)`): see failure modes.

## Launcher wiring (S2)

S2-a (this folder) adds the session plumbing. S2-b teaches container-keyed
consumers about workspace containers. S2-c wires the launcher, spawn_agent
and the dormant-wake path (below). Plan: `Memory/sulla/shared-workspaces/S2-PLAN.md`.

**Decision.** `LaunchWorkspaceDecider.decide({ kind, agentSlug, sandboxed,
repo, branch, workspace, runLocation })` → `WorkspaceNeedDecision`. A launch
without a decision is `sandboxed`. Subconscious writers and `standalone`
launches are always sandboxed. In S2, `none` still gets today's per-agent
container (a process host is still needed for CLI providers and agent-local
tools); only `shared` changes anything.

**Session.** A shared run joins `sulla-ws-<owner>--<repo>` (physical
container) under a virtual pod id `sulla-wss-<jobId>-<taskIndex>`, so the
runtime registry, leases and tool sessions stay one-per-agent. Per session:

| What | Guest path | In the container |
|---|---|---|
| Secrets + lease files | `/dev/shm/sulla-agent-secrets/ws-<slug>/<sessionId>.<jti>` | `/run/secrets/sulla-ws/<sessionId>.<jti>` (`SULLA_AGENT_SESSION_DIR`) |
| Provider files | `<provider-transport>/ws-<slug>/<sessionId>.XXXXXXXX` (`ContainerProviderFileTransport.create(parent, { containerParent, prefix })`) | `/run/sulla-provider-files-ws/<dir>` |
| Home, tmp | `<root>/.sulla/agents/<sessionId>/{home,tmp}` | same path |

The secret parent is root-owned `0711` (each session dir in it is `0700`,
owned by the workspace user), so a session can reach its own dir by name but
cannot list the others'. The two parents are bind-mounted read-only once, at create
(`SharedWorkspaceContainerSpec`), and created by `prepareDirectories` before
any create/start (a missing bind source fails the start; `/dev/shm` is empty
after a VM restart). Session dirs sit under `ws-<slug>/`, so the launcher's
per-agent sweeps never match them. Job ids contain no `.`, so `.` separates
a session id from its per-lifecycle suffix and the sweeper can always map a
leftover dir back to its owner.

**Shared Git metadata.** The main `.git` directory is root-owned `0750`;
`config`, `hooks`, `info`, and `packed-refs` are root-owned and read-only
(`config`/metadata files `0644`, hook/info directories `0755`). The root
workspace refresher runs `fetch --prune` and `pack-refs --all --prune`, then
reasserts the protected config/ref-file modes. Only `objects`, `refs`, and
`logs` are group-shared (`02770` directories, `0660` regular files), while
`.git/worktrees` is base-owned `02750` and each worktree admin directory is
session-owned `02750` (`config.worktree`, when present, stays root-owned).
Each admin directory is resolved from the worktree's validated `.git` gitfile
and checked against its `gitdir` back-pointer and `commondir`; it is not
guessed from the worktree basename. Git commands that inspect or change a
worktree run as that worktree's owner with the common dir and configuration
environment pinned explicitly. The protected common config sets
`push.default=current` and `push.autoSetupRemote=false`, and removes any old
`fetch.prune` value. The root `WorkspaceOriginRefresher` alone runs
`fetch --prune` and packs refs; sessions must not run `fetch --prune` or
`branch -d`, because packed refs and common refs are root-owned/read-only.

**Image.** The in-container `sulla` CLI reads `SULLA_AGENT_SESSION_DIR` from
its own environment or, when an agent shell scrubbed it (Codex), from the
nearest ancestor process's `/proc/<pid>/environ` (the same walk as
`SULLA_TOOL_SESSION`). The name avoids `SECRET`/`KEY`/`TOKEN`, which shell
environment policies drop. It must be a real directory (not a symlink)
directly under `/run/secrets/sulla-ws/` with a `[A-Za-z0-9_.-]` name; a set
but invalid value fails the call (exit 77) instead of falling back. Unset
everywhere, the CLI keeps `/run/secrets/sulla-agent`. Images
built with that CLI carry `com.sulla.agent.shared-workspace="1"`; until one is
pinned, `EnsuredAgentImageProvider` refuses and every shared decision runs
sandboxed.

**Close.** `WorkspaceDetachPolicy.classify(reason, { recoverExistingWorkspace, runtimeDraining })`:
`keep` for `delegated-task-parked`, `conversation-idle-timeout`,
`provider-or-model-switch`, `container-disappeared`, app quit
(`service-dispose`, `runtime-shutdown-draining`, any `*shutdown*`/`*quit*`
reason), any close with `runtimeDraining: true`, and
`lifecycle-startup-failed` on a resume; `detach` for everything else. Tasks
recovered on restart therefore keep their lease and session home. spawn_agent
closes with `runtime-shutdown-draining` (`WorkspaceDetachPolicy.RUNTIME_DRAINING`)
when the runtime drains or the run was interrupted. The workspace container is
never stopped or removed by an agent close.

**How a launch gets here (S2-c).**
- Callers decide once per TASK: spawn_agent and BackendGraphWebSocketService's
  delegated wake (dormant/tab) go through `TaskWorkspacePin`. The first launch
  calls `LaunchWorkspaceDecider.decide` (effective run location) and stores
  the decision on the job task (`workspaceDecision`); every later launch of
  that task (park/wake, dormant or tab wake, restart recovery, reopen) reuses
  it. The mode the first lifecycle actually ran in (`shared`, or `sandboxed`
  after a logged fallback) is stored as `workspaceMode` and passed as
  `AgentContainerLifecycleRun.pinnedWorkspaceMode` on every resume. Ordinary
  chats and memory writers pass none.
- **Tasks from before shared workspaces stay sandboxed
  (`LegacyTaskWorkspaceMode`).** A task that ran before this build has no
  `workspaceMode` and no `workspaceDecision`, and its own container may hold
  unpushed commits. An unpinned task with any lifecycle history is pinned
  `sandboxed`: it never joins, never attaches a worktree and never throws for
  the workspace, and the `sandboxed` pin is stored. History is
  `recoverExistingWorkspace`, `status: parked`, the job's `restartResumeCount > 0`, a
  stored `lastState`, a delegated `containerPersistenceKey` or an earlier
  assistant turn on the thread, or (hidden tasks; spawn_agent reads the job
  task as stored before the run marks it running) `startedAt` or
  `status: running`. Tab tasks are created `running` with `startedAt`, so
  those two do not count for them. Only a truly fresh first launch decides
  `shared`. spawn_agent, the WebSocket dormant/tab/restart wake and the
  launcher (an unpinned recover) all use the one class. One lease-holder
  exception: the `shared` pin write is retried (`TaskWorkspacePin`), and if
  it still failed, an unpinned task whose own session (`jobId#taskIndex`)
  still holds the writer lease of its stored shared decision resolves
  `shared` (`SharedWorkspaceHolderEvidence`, read by spawn_agent and the
  WebSocket wake), so its worktree is not stranded. Builds with shared
  workspaces never shipped before this rule, so no legacy task holds one.
- **Resumes never fall back.** Pinned `sandboxed` skips the join (today's
  path). Pinned `shared` must rejoin: any fallback reason or join error, or
  a stored decision that is no longer `shared`, becomes a retryable
  `AgentLaunchError`, so spawn_agent re-parks and retries instead of moving
  the task into a private container away from its worktree. Only a first
  launch may fall back. A startup failure on a resume keeps the lease.
- One live session per task: `SharedWorkspaceLiveSessions` refuses a second
  join for the same `jobId#taskIndex` while the first is live
  (`SharedWorkspaceSessionBusyError` → retryable `AgentLaunchError`); the
  claim ends on close.
- The `[Shared workspace]` / `[Container workspace]` prompt note is restated
  for every lifecycle (`WorkspacePromptNote`).
- `createAgentContainerLifecycle` has one branch point right after the image
  and host relay are ready: `SharedWorkspaceLaunch.join` (from
  `sharedWorkspaceServicesFactory.launch()`, so launches and tools share one
  reset gate, ensure single-flight and fetch TTL). Fallbacks to today's path
  are logged as `[WorkspaceDecision] fallback=sandboxed …`: subconscious
  writer or standalone launch, antigravity, pinned CLIs, a `workspacePath`
  seed, a reset in progress, an image without the label, a workspace
  container without the label or the session parent binds, an ensure or
  attach failure. A live writer on the branch fails the launch
  (non-retryable `AgentLaunchError`).
- A joined run skips the per-agent removal gate, retained-container
  recovery, persistence dirs, memory seed, `docker create`/start, mount
  check, Files actor and network join (all once per workspace). It keeps
  the leases, MCP session, bridges and MCP probe.
- **Egress.** CA trust env is container env, set when the workspace
  container is created (`docker exec` cannot add a bind). So a session's
  egress is derived from the container, like a retained per-agent
  container: `caPresent` from its `sulla.threat-proxy.ca` label (and, with
  egress enforced, its CA mount), no per-session egress binds or env. The
  launcher still runs `prepareAgentEgress()` at join (it re-applies the
  policy) but only to compare: with egress enforced,
  `SharedWorkspaceContainerCompatibility` refuses a container whose CA label
  differs from the CA state now, or that is labelled `present` without the CA
  mount. A first launch then falls back (logged); a resume retries, except
  for a container whose only problem is CA `absent` while present now
  (`caBehind`): a resume joins it (logged) only while another session keeps
  it busy (`SharedWorkspaceLiveSessions.idleExcept`), since every session in
  it already ran direct, so busy neighbours cannot fail a parked task. An idle
  `caBehind` container is refused instead: the claim is released, the join's
  recycle removes it, and the retried resume joins a fresh one with the CA.
- **Stale containers.** A workspace container created with the CA `absent`
  while the CA is present now keeps the threat-proxy watcher in direct mode
  for as long as it runs; one created `present` while the CA is gone now
  points its trust env at a missing CA. Both are stale. We chose to recycle it rather than wait for a
  reset: the check marks it stale, and `StaleWorkspaceContainerRecycler`
  removes the container (only the container, under the closed reset gate and
  `ensure.lock`: root, worktrees, leases, homes and session dirs are binds
  and stay) as soon as no session of this process runs in it, at the join
  that found it or at the last session's close. The next ensure recreates it
  with current egress args; parked sessions resume into the new container. The probe runs
  with `--workdir <worktree>` and is the session's first exec.
- Runtime binding: `podId` = session id, `workspacePath` = worktree,
  `exec = { container, workdir, env }`. `CommandRunner` (agent-local tools)
  and provider spawns use `docker exec --workdir <worktree> --env …`; the MCP
  tool config goes to the session secret dir; Codex config/cleanup execs get
  the session `HOME`/`CODEX_HOME`.
- Liveness subscribes to the physical container: a workspace death aborts
  every session in it, each closing with `container-disappeared` (keep).
- Close: session secret dir and provider files always go, then
  `SharedWorkspaceSessionRelease.release(session, reason, {
  recoverExistingWorkspace, runtimeDraining })` with `runtimeDraining =
  agentExecutionReadiness.draining || metadata.runtimeInterrupted`. The
  receipt carries `workspaceGitState` in the sandboxed close's shape
  (`SharedWorkspaceGitStateSummary`: from the detach reports, or a fresh
  worktree inspection when the worktree is kept; `receiptPath` is empty and
  `written` false because no receipt file is written; `dirtyFiles` counts
  dirty worktrees, not files).
  spawn_agent uses `runtime-shutdown-draining` only for shared sessions; a
  per-agent container still closes with `delegated-job-finished` (its
  before-stop hook runs as before).
- perf.log: `[WorkspaceJoin] mode=… rule=… reason=… job=… task=…` for every
  decided launch; shared joins add `repo= branch= session= imageMs= ensureMs=
  checkMs= attachMs= dirsMs= firstExecMs= totalMs=` (W2).
- Launcher sweeps: the startup secret sweep never touches `ws-*`; the
  orphan reaper lists `workload=agent` only; the threat proxy's demand counts
  both workloads (`AgentRuntimeWorkloads`).

**Limits.** `SULLA_WORKSPACE_MEMORY` (default `12g`), `SULLA_WORKSPACE_CPUS`
(default unset = all VM CPUs), `SULLA_WORKSPACE_PIDS` (default `8192`),
`--oom-score-adj 500`. The defaults are an unverified proposal awaiting
Jonathon's pick.

## Agent tools

- `workspaces/reset_workspace {repo, confirm?}`: without `confirm: true` it only
  lists attached writer jobs (any agent); with it, and only for manager agents
  (`coding-manager`, `director`, `account-manager`, `project-manager`, from the
  caller's graph metadata; `WorkspaceResetCallerPolicy`), runs `WorkspaceReset.reset` and returns
  `restored`, `rescued` (kind, bundle/patch/untracked paths), `rescuedStashes`,
  `attachedJobs`, `preservedRoot` and `durationMs`.
- `workspaces/run_branch_tests {repo, branch, command, timeoutSeconds?}`:
  `BranchTestRunner.run`. Runs in the worker's own worktree when it exists (sees
  uncommitted work), else a detached tree at `origin/<branch>`; output goes to a
  temp file outside the worktree, the last 16 KB is returned, and
  `worktreeChanged` flags a command that itself changed HEAD or `git status`.
  The command runs against the worker's own tree and must not write: installs
  and snapshot updates are refused (`BranchTestCommandPolicy`; a text guard,
  not a snapshot copy). The run holds a reset-gate read token from attach to
  detach, so a reset waits for it (the gate is reentrant for readers, so the
  nested ensure/attach/detach do not deadlock).
  Concurrent runs on one branch share one read-only tree; the last one removes it.

## Who gets a workspace (`WorkspaceNeedPolicy`)

Agents with no code work get **no workspace and no worktree** (W1/W3).
`WorkspaceNeedPolicy.decide(definition, launch)` is pure; the caller passes
definition facts (`slug`, `allowed_tools`, effective `run_location`,
`run_sandboxed`, `model_slot`, `config`) and launch facts (`kind:
chat | delegated | memory-writer`, `sandboxedOverride`, `workspaceOverride`,
`repo`, `branch`). First match wins:

| # | Rule (`rule`) | Result |
|---|---|---|
| 1 | `memory-writer` launch | `none` |
| 2 | Run sandboxed: spawn `sandboxed` override, else definition `run_sandboxed` (`WorkspaceIsolationPolicy`) | `sandboxed` (today's own container, W8) |
| 3 | Effective `run_location` is `vm` | `none` |
| 4 | `launch-override`: launch `workspaceOverride` `code`/`none` | that need |
| 5 | `definition-config`: `config.workspace: code` or `none` (config.yaml) | that need |
| 6 | `subconscious`: `config.type` or `model_slot` is `subconscious` | `none` |
| 7 | `workspace-section-excluded`: `config.exclude_sections` has `workspace` | `none` |
| 8 | `tool-list`: explicit `allowed_tools` | `code` only with a git tool that changes a checkout (`git_commit`, `git_push`, `git_checkout`, `git_clone`, `git_worktree`, `git_branch`, …, or a whole-category grant: `github`, `github/*`, `git`, `git/*`, `*`); read-only git, GitHub API tools and `exec` alone are `none` |
| 9 | `code-agent-catalog`: slug in `CodeAgentCatalog` | `code` |
| 10 | `default-none` (ordinary chats, managers, designers, lookups) | `none` |

A `code` need becomes `shared(repo, branch?)` when the launch carries a
valid GitHub repo, else `sandboxed` (own container, the agent clones, as
today). **The repo says where, never whether**: a product owner whose brief
names a repo still gets `none`.

Why a catalog: 15 of 16 built-ins and every coding-worker Use Case ship
`tools: []` (all tools), so tool lists cannot tell a coding worker from a
product owner. The catalog is the last data rule and only shrinks; to change
an agent, set `workspace: code` or `workspace: none` in its config.yaml.

Today's catalog (`delegated`, with a repo):
- **shared**: coding-manager (W5 in place), generalist, builder,
  quick-fixer, advisor, sonnet-worker, codex-luna-worker, codex-sol-worker,
  test-implementer; codex-test and code-researcher by their tool lists.
- **none**: account-manager, project-manager, director, integrator,
  premortem-planner, ui-test-manager, designer, mockup-designer,
  analytics-worker, lookup, haiku-worker, conversationalist (excludes the
  workspace section), domain-memory-writer (subconscious), thinkers and
  planners with read-only git tools, reviewers like codex-astra-reviewer,
  heartbeat (vm), every ordinary chat.
- opus-worker is stored as `run_location: vm`; pass the **effective** run
  location (`effectiveAgentRunLocation` turns `vm` into `container` under
  sulla-runtime), so it is a catalog code agent there.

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
`.sulla/` (leases, locks, install marker, `rescue/`). Git commands use a
scrubbed nonexistent `HOME`/`XDG_CONFIG_HOME` and `/dev/null` excludes. The root is
bind-mounted at the **same path** inside the container, because git worktree
metadata stores absolute paths. Branch slugs are readable plus an 8-char hash,
so `feature/a` and `feature-a` never collide.

Locks are kernel `flock`s. For anything that runs in the workspace
container they are taken **inside the container**, around the git/yarn
process itself: `docker exec <c> timeout -k 5 <s> flock -w <w> -E 75
<lockfile> sh -c …`. The lock lasts exactly as long as that process (and any
child holding the fd), never just as long as the `docker exec` client, and
the in-container `timeout` kills the whole process group a few seconds
before the host timeout, so a host timeout, a Sulla crash or a lost exec
channel cannot leave yarn running under a released lock. The state dir is
bind-mounted at the same path, so the few guest-side locks (lease swaps,
reset wipe) are the same kernel locks. There is never a lock file to go
stale. A deadline hit surfaces as `WorkspaceCommandTimeoutError`.

Lock order, always outermost first: `ensure.lock` < `git.lock` <
`packages-gate.lock` < `packages.lock`, except that moving the main
checkout takes `git.lock` briefly inside the packages locks (nothing takes
a packages lock while holding `git.lock`).

| Lock | Held by | Mode |
|---|---|---|
| `ensure.lock` | container create/start, first clone, reset remove/wipe | exclusive |
| `git.lock` | `worktree add/remove/prune`, branch fast-forward, read-only refresh, main checkout move, reset ref rescue and wipe (fetches are **not** under it) | exclusive |
| `leases.lock` | lease compare-and-swap | exclusive |
| `packages.lock` | install: exclusive; test/run (`runShared`): shared | both |
| `packages-gate.lock` | installer holds it exclusively while waiting; readers pass it briefly | anti-starvation |

In-process, `ensure` and origin fetches are single-flighted per repo, lease
decisions are serialized per repo+branch, and the reset gate is a
reader/writer gate: ensure, attach, attachReadOnly, detach and `install`
hold a read token; a reset closes the gate to new readers and waits for the
running ones to drain.

## Disk budget per agent (W3)

- **node_modules**: 0. A worktree's `node_modules` (root and each workspace
  package, depth ≤ 4) are symlinks into the main checkout's single install.
  `node_modules` (no slash) is added to the shared `info/exclude`, because a
  `node_modules/` gitignore rule does not match a symlink. Attach compares
  the worktree's lockfile hash with the main install marker; a branch whose
  lockfiles differ is never linked to the main install but gets its own
  install for that worktree only (marker `node_modules/.sulla-install.sha256`,
  so the next attach reuses it), and the main install other agents use is
  never rewritten. `SharedPackageStore.install(workspace, worktreePath)`
  does the same on demand.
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
- **Sulla killed mid-commit**: the in-container git process finishes or is
  killed by its deadline; its flock goes with it. On the next writer attach
  that takes the lease over (no lease, or a lease of a job the probe reports
  dead; never a job re-acquiring its own lease) an `index.lock`/`HEAD.lock`
  older than a minute is removed, unless a git process is still running in
  that worktree. A newly added worktree stays locked as `sulla-initializing`
  until checkout/reset, permissions, and config validation all succeed; a
  validated interrupted initialization is removed and recreated only when
  the path is root- or checkout-owned. Session-owned or unrecognized paths
  fail closed and are never wiped. A stale registration whose worktree path
  is absent is unlocked and pruned. An existing partial path with invalid
  gitfile/admin metadata is preserved and fails closed rather than being
  wiped; a killed clone leaves only `main.tmp/`, discarded next ensure.
- **150 agents joining within 10 s**: one in-flight ensure per repo per
  process, plus `ensure.lock` and re-checks inside it across processes:
  exactly one container, one clone, one install (the install re-checks its
  marker under the exclusive lock). Attaches share one fetch per repo per
  10 s, outside `git.lock`; only the short `worktree add` is serialized.
- **Dump a workspace while agents are attached** (`WorkspaceReset`): the
  gate stops new ensures/attaches/installs and waits for running ones to
  finish. Then the agent image is resolved through the registry's image
  provider (`SharedWorkspaceRegistry.resolveImage`, the same one the rebuild
  uses). If it is unavailable (not pulled/built yet, or no
  `com.sulla.agent.shared-workspace=1` label), the reset throws
  `WorkspaceResetImageUnavailableError`, the gate reopens, and nothing is
  rescued, moved, removed or wiped: the old container keeps serving. Next,
  under `ensure.lock` and `git.lock`, every process in the workspace
  container except pid 1 is frozen (`kill -STOP -1` as container root), so
  attached sessions cannot commit or edit between the rescue snapshot and
  the wipe; the snapshot is taken only after the freeze (a container that is
  not running sends the reset down the move-aside path), and if the wipe
  itself fails the sessions are resumed (`kill -CONT -1`). Every worktree's branch is recorded; local-only work (worktrees
  unpushed, dirty or not inspectable) is saved to
  `.sulla/rescue/<timestamp>/` (a `git bundle` of unpushed commits, a binary
  patch of uncommitted changes, a tarball of untracked files). Git outputs
  are redirected into a root-owned `0700` staging directory; untracked files
  are read by `tar` as the worktree owner. Every
  other local branch origin lacks plus every stash entry goes into
  `refs.bundle` (stashes as `refs/sulla-rescue/stash-<n>`); all are
  reported in `rescued` (`kind: worktree | branch | stash`). Then, under
  `ensure.lock` and `git.lock`, the container is removed (the store volume
  is kept) and `main/`, `wt/`, `wt-ro/` and the install marker are deleted;
  the workspace is re-ensured fresh (no single-flight or cache reuse), and every branch on origin is
  re-attached at the same path (W4). Leases are kept, so attached agents
  find their branch where it was; their in-flight commands fail when the
  container goes. If the old workspace cannot even be inspected, the whole
  checkout and worktrees are moved into `rescue/` instead of deleted (run
  `git worktree repair` there to use them).

## Known limits

- **Session state uses per-session UIDs.** Secret and provider-file
  directories are owner-only; provider files are owner-readable only. Shared
  workspace sessions still share the workspace GID for Git's shared object
  and ref stores, so shared worktree content and package-store access must
  remain group-readable but not group-writable. Read-only `runShared` commands
  drop to an unprivileged uid before running branch scripts.
- `SharedWorkspaceLiveSessions` and the stale recycler only see sessions of
  this app process (one desktop app per VM).

- Push detection reads the VM mirror, which `GitMirrorCache` refreshes at most
  every 15 minutes; a just-pushed branch can read as "unpushed". That errs on
  the safe side (kept, bundled), never on losing work.
- `flock -E 75` reports a lock timeout; a wrapped command that itself exits 75
  would be reported as a timeout too.
- The reset gate is in-process; a second Sulla process is protected by the
  guest locks (`ensure.lock`/`git.lock` around remove and wipe), not by the
  gate.
- `runShared` (test/run commands) does not hold a gate token, so a long
  test run cannot block a reset; it fails when the container goes.
- The reset freeze stops processes already in the container. A new
  `docker exec` started between the freeze and the wipe (another Sulla
  process, or `runShared`) is not frozen; the in-process gate blocks new
  ensures/attaches, so only such out-of-gate commands can still write in that
  short window.
- The workspace image must provide `flock` (util-linux) and `timeout`
  (coreutils or busybox); `node:22-bookworm-slim` does.
- The worktree lockfile check hashes root lockfiles only (`package.json`,
  `yarn.lock`, `.yarnrc.yml`, `pnpm-lock.yaml`, `package-lock.json`), like
  the main install marker.
- The running-git check before removing a stale `index.lock` sees only
  processes in the workspace container.
- Sparse paths are not re-applied on reset.

## Acceptance runbook (W1-W3, W7, W8)

`scripts/shared-workspace-acceptance/` measures the acceptance numbers with
the real classes above. It runs **inside the Sulla VM as root** with the VM's
own Node (no tsx, no install): `register.mjs` resolves `@pkg/*` and
extensionless imports, and `LocalGuestCommands` fills the
`WorkspaceGuestCommands` port with local processes. It refuses to start (and
to start each new level or worktree batch) below 5 GB free on `/mnt/data` or
Docker's root, never starts a container of its own, and undoes every load
job, worktree and harness branch it made in `finally` and on Ctrl-C.

1. Get a copy of the harness into the VM (any disposable path on the data disk, not `/tmp`):
   `git clone --depth 1 --filter=blob:none --sparse -b epic/shared-workspaces https://github.com/praxeic/sulla-desktop /mnt/data/sulla-acceptance && git -C /mnt/data/sulla-acceptance sparse-checkout set scripts pkg/sulla-desktop/agent pkg/sulla-desktop/backend pkg/sulla-desktop/utils pkg/sulla-desktop/vault-broker`
2. Check without starting anything:
   `cd /mnt/data/sulla-acceptance && sudo node --experimental-transform-types --no-warnings --import ./scripts/shared-workspace-acceptance/register.mjs ./scripts/shared-workspace-acceptance/run.ts --scenarios all --dry-run`
3. W2 + W3 (shared, minutes, no model calls; `--warm` creates the workspace once if needed and removes it afterwards):
   `sudo node --experimental-transform-types --no-warnings --import ./scripts/shared-workspace-acceptance/register.mjs ./scripts/shared-workspace-acceptance/run.ts --scenarios w2,w3 --warm --sparse pkg/sulla-desktop/agent --json-out /mnt/data/sulla-acceptance/w2w3.json`
4. W1 (10 vs 150 agents; spends model tokens, ramp is paced by the wake gate):
   `... run.ts --scenarios w1 --levels 10,150 --samples 5 --task-extra '{"repo":"praxeic/sulla-desktop"}'`
   W7: `--scenarios w7 --w7-agents 500`. W8: `--scenarios w8 --w8-sandboxed 10`. Sandboxed W1/W3: `--mode sandboxed`.
5. Delete the copy: `rm -rf /mnt/data/sulla-acceptance`.

What each number is:
- **W2**: fresh `SharedWorkspaceServices` → `registry.ensure` (fast path:
  probe, origin refresh, main-is-current check) → `worktrees.attach` on a new
  branch (lease, refresh, `worktree add`, module links) → first
  `docker exec --workdir <worktree>`; limit 5 s. One untimed ensure runs first
  so an origin move (main checkout sync) is not counted as a join. No-clone/no-install evidence: install marker, main HEAD,
  `main/.git` inode, `main/node_modules` inode+mtime and `main.tmp/` unchanged,
  plus a `docker top` watch of the workspace container during the join.
  Excludes the S2 launcher and the `GitMirrorCache` GitHub fetch (the
  workspace-from-mirror fetch is included).
- **W3**: (`du -sxk` of the workspace root + container `SizeRw` + store
  volume) after N attaches minus before, divided by N; limit 50 MB.
  Sandboxed: per-agent container `SizeRw` of N sandboxed load agents.
- **W1/W7**: median `[TurnTiming] firstVisibleTextMs` (perf.log, already
  emitted by `TurnTiming.markFirstVisibleText`; no new instrumentation) of a
  fixed reference turn while N hidden `spawn_agent` load agents run; each
  level ≤ 1.2× the first level. W2 joins are also measured under each level.
  `--reference chat` uses the real chat surface (you send "ping" per sample).
- **W8**: sandboxed load agents (`sandboxed: true` spawn override) and shared
  joins on the same repo at once: each sandbox has its own
  `com.sulla.workload=agent` container that does not mount the shared root,
  the shared container keeps its labels, and the joins still meet W2.

Load agents and the reference turn need the S2 wiring (spawn fields for the
repo and `sandboxed`) to exercise shared mode; until then they run sandboxed
as today. Pass S2's real field names with `--task-extra`.
