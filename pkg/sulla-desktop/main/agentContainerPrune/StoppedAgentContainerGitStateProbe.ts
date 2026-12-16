// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  AGENT_WORKSPACE_GIT_STATE_SCRIPT,
  AGENT_WORKSPACE_GIT_STATE_WRAPPER,
  AgentWorkspaceGitStateParser,
} from '@pkg/agent/services/AgentWorkspaceGitStateRecorder';

import type { AgentContainerInventoryItem } from './AgentContainerPruneTypes';
import type { GuestScriptRunnerPort } from './GuestConversationWorkspaceRemover';

/** What an offline look at a stopped container proved about the git work `docker rm -v` would destroy. */
export type StoppedAgentContainerGitState =
  | { state: 'clean'; detail: string }
  | { state: 'unpushed-work'; detail: string }
  | { state: 'unknown'; detail: string };

/** Asked by AgentContainerGitSafetyGate when a stopped container has no usable git-state receipt. */
export interface StoppedAgentContainerGitStatePort {
  probe(container: AgentContainerInventoryItem): Promise<StoppedAgentContainerGitState>;
}

export interface StoppedAgentContainerGitStateProbeOptions {
  /** VM data-disk directory that must exist before any copy is made (never the RAM-backed root or /tmp). */
  scratchVolume:      string;
  /** VM directory for bounded `docker cp` copies; one sub-directory per job, deleted after each probe. */
  scratchRoot:        string;
  /** Whole guest run, all steps included. */
  timeoutMs:          number;
  /** More repositories than this is not proven; the container is kept. */
  maxRepos:           number;
  /** A repository copy larger than this is abandoned (unknown, kept). */
  maxCopyBytes:       number;
  /** A copy is only attempted when the scratch disk keeps this much free after a max-size copy. */
  minFreeBytesAfterCopy: number;
  /** Seconds the git-state script may run per repository inside the sandbox. */
  gitSeconds:         number;
  /**
   * The guest Python stops itself this long before `timeoutMs`, so it can still answer `unknown`,
   * delete its scratch copies and remove its sandboxes before the caller gives up on it.
   */
  guestReserveMs:     number;
  /**
   * Absolute in-container package-manager cache directories (CARGO_HOME, GRADLE_USER_HOME, ...).
   * Git clones under them are dependencies, not agent work, and are not counted.
   */
  cacheDirectories:   readonly string[];
  /** How long an `unknown` answer is reused before the same stopped run is probed again. */
  unknownRetryMs:     number;
  /** Most container runs whose answers are remembered; the oldest is forgotten first. */
  maxCachedResults:   number;
}

export interface StoppedAgentContainerGitStateClock {
  now(): number;
}

const DEFAULT_OPTIONS: StoppedAgentContainerGitStateProbeOptions = {
  scratchVolume:         '/mnt/worktrees',
  scratchRoot:           '/mnt/worktrees/_scratch/agent-container-git-probe',
  timeoutMs:             180_000,
  maxRepos:              8,
  maxCopyBytes:          1024 ** 3,
  minFreeBytesAfterCopy: 5 * 1024 ** 3,
  gitSeconds:            20,
  guestReserveMs:        30_000,
  cacheDirectories:      [],
  unknownRetryMs:        60 * 60_000,
  maxCachedResults:      512,
};

/**
 * Proves, without starting it, whether a STOPPED agent container holds git work
 * that `docker rm -v` would destroy. Removal deletes the writable layer and the
 * container's anonymous volumes; bind mounts and named volumes survive, so they
 * are not inspected.
 * 1. `docker diff` (works on stopped containers): no added/changed path under a
 *    `.git` directory means the agent created or touched no repository in the
 *    writable layer. Git clones inside package-manager caches (node_modules,
 *    .cache, .npm, .yarn, .pnpm-store) are dependencies, not agent work.
 * 2. Anonymous volumes (64-hex names) are searched read-only for `.git`.
 * 3. Each repository found is mounted read-only into a throwaway sandbox of the
 *    container's own image (no network, read-only root, no capabilities) and the
 *    shared git-state script counts dirty files, unpushed commits and stashes.
 *    A repository created in the container is read straight from its overlay
 *    upper dir when the graph driver exposes one (overlay2); otherwise (the
 *    containerd snapshotter) it is copied with a size-capped `docker cp` into a VM
 *    scratch directory that is deleted afterwards. Running git in the sandbox
 *    means a repository's own config (filters, hooks) never runs as VM root.
 * Anything that cannot be proven is `unknown`, which keeps the container.
 * Assumption (not re-verified here): `docker diff` lists every path the run added
 * or changed in the writable layer, and nothing writes into a stopped
 * container's layer (no `docker cp` into it) until it is started again.
 * The guest run has its own deadline below `timeoutMs`; every sandbox carries a
 * label naming the probed container, and leftovers from an earlier, killed probe
 * of that container (sandboxes and scratch copies) are removed when the next
 * probe of it starts.
 * Answers are cached per container run (id + StartedAt + FinishedAt) for the
 * life of this instance, which the runtime factory keeps across prune passes:
 * a stopped run's writable layer does not change until it is started again,
 * and a restart changes StartedAt. `unknown` answers expire after
 * `unknownRetryMs`, so transient failures are retried, but an unprovable
 * container is not re-probed every pass.
 */
export class StoppedAgentContainerGitStateProbe implements StoppedAgentContainerGitStatePort {
  private static readonly SCRIPT = String.raw`
import json, os, re, shutil, signal, stat, subprocess, sys, tarfile, tempfile, time

HEX64 = re.compile(r"[0-9a-f]{64}")
# Package-manager caches clone git dependencies (e.g. /tmp/.cache/yarn/v6/.tmp/<hash>/.git); they are not agent work.
CACHE_PARTS = {"node_modules", ".cache", ".npm", ".yarn", ".pnpm-store", ".cargo", ".gradle", ".gem", ".bundle"}
# Absolute cache directories from the agent container's runtime environment (CARGO_HOME, GEM_HOME, ...).
CACHE_DIRS = []
SANDBOX_LABEL = "com.sulla.git-probe-for"
# [monotonic deadline]; set once in entry().
DEADLINE = [0.0]

class Deadline(BaseException):
    pass

def on_alarm(signum, frame):
    raise Deadline()

def remaining():
    return DEADLINE[0] - time.monotonic()

def is_cache(path):
    if any(part in CACHE_PARTS for part in path.split("/")):
        return True
    return any(path == base or path.startswith(base + "/") for base in CACHE_DIRS)

def answer(value):
    sys.stdout.write(json.dumps(value))
    sys.exit(0)

def unknown(detail):
    answer({"state": "unknown", "detail": detail})

def run(args, timeout):
    return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, check=False)

def git_roots_from_diff(output):
    # A/C entries under a .git directory name the repository root; D entries are ignored
    # because a deletion inside a surviving .git also marks that .git directory as C.
    roots, added = set(), set()
    for line in output.splitlines():
        if len(line) < 3 or line[1] != " ":
            continue
        kind, path = line[0], line[2:]
        if kind == "A":
            added.add(path)
        if kind not in ("A", "C"):
            continue
        if "/.git/" in path:
            root = path[:path.index("/.git/")] or "/"
        elif path.endswith("/.git"):
            root = path[:-5] or "/"
        else:
            continue
        if not is_cache(root):
            roots.add(root)
    return roots, added

def git_roots_in_volume(source, budget):
    found = []
    base_depth = source.rstrip("/").count("/")
    device = os.lstat(source).st_dev
    for current, dirs, files in os.walk(source, followlinks=False):
        budget[0] -= len(dirs) + len(files)
        if budget[0] < 0:
            raise RuntimeError("anonymous volume scan exceeded its entry budget")
        if ".git" in dirs or ".git" in files:
            found.append(current)
        keep = []
        for name in dirs:
            if name == ".git" or name in CACHE_PARTS:
                continue
            full = os.path.join(current, name)
            info = os.lstat(full)
            if stat.S_ISDIR(info.st_mode) and info.st_dev == device and full.count("/") - base_depth <= 6:
                keep.append(name)
        dirs[:] = keep
    return found

class CappedReader:
    def __init__(self, stream, cap):
        self.stream, self.cap, self.total = stream, cap, 0
    def read(self, size=-1):
        chunk = self.stream.read(size if size and size > 0 else 65536)
        self.total += len(chunk)
        if self.total > self.cap:
            raise RuntimeError("repository copy exceeds the size cap")
        return chunk

def copy_out(docker, cid, root, dest, cap):
    if not hasattr(tarfile, "data_filter"):
        raise RuntimeError("python tarfile has no safe extraction filter")
    proc = subprocess.Popen([docker, "cp", cid + ":" + root, "-"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        with tarfile.open(fileobj=CappedReader(proc.stdout, cap), mode="r|") as archive:
            for member in archive:
                archive.extract(member, dest, filter="data")
        if proc.wait(timeout=30) != 0:
            raise RuntimeError("docker cp failed")
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
    copied = os.path.join(dest, os.path.basename(root.rstrip("/")))
    if not os.path.isdir(copied):
        raise RuntimeError("docker cp produced no directory")
    for current, dirs, files in os.walk(copied):
        for name in dirs + files:
            os.lchown(os.path.join(current, name), 0, 0)
    os.lchown(copied, 0, 0)
    return copied

def remove_sandboxes(docker, cid):
    # Sandboxes are labelled with the container they probe; remove any a killed earlier probe left behind.
    try:
        listed = run([docker, "ps", "-aq", "--filter", "label=" + SANDBOX_LABEL + "=" + cid], 15)
        ids = [line.strip() for line in listed.stdout.decode("utf-8", "replace").splitlines() if line.strip()]
        if ids:
            run([docker, "rm", "-f"] + ids, 30)
    except Exception:
        pass

def remove_stale_scratch(job_dir, cid):
    # Scratch copies of this container left by a killed earlier probe.
    try:
        names = os.listdir(job_dir)
    except OSError:
        return
    for name in names:
        if name.startswith(cid[:12] + "-"):
            shutil.rmtree(os.path.join(job_dir, name), ignore_errors=True)

def sandbox(docker, cid, image, user, host_path, request):
    if any(ch in host_path for ch in ",\n\r\t"):
        return {"source": host_path, "error": "path cannot be bind-mounted safely"}
    budget = min(request["gitSeconds"] + 30, remaining())
    if budget < request["gitSeconds"] + 5:
        return {"source": host_path, "error": "offline git probe deadline reached before this repository was checked"}
    args = [docker, "run", "--rm", "--pull", "never", "--label", SANDBOX_LABEL + "=" + cid,
        "--network", "none", "--read-only", "--tmpfs", "/tmp",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "256",
        "--env", "HOME=", "--mount", "type=bind,source=" + host_path + ",target=/probe/repo,readonly",
        "--entrypoint", "sh"]
    if user:
        args += ["--user", user]
    args += [image, "-c", request["wrapper"], "sulla-git-state-wrapper", str(request["gitSeconds"]), request["script"], "/probe/repo"]
    try:
        result = run(args, budget)
    except subprocess.TimeoutExpired:
        return {"source": host_path, "error": "sandboxed git-state run timed out"}
    if result.returncode != 0:
        return {"source": host_path, "error": "sandboxed git-state run exited " + str(result.returncode)}
    return {"source": host_path, "stdout": result.stdout.decode("utf-8", "replace")}

def main(request, docker, cid):
    remove_sandboxes(docker, cid)
    inspected = run([docker, "inspect", "--type", "container", cid], 15)
    if inspected.returncode != 0:
        unknown("docker inspect failed")
    info = (json.loads(inspected.stdout) or [None])[0] or {}
    state = info.get("State") or {}
    if state.get("Running") or state.get("Restarting") or state.get("Paused"):
        unknown("container is running")
    diff = run([docker, "diff", cid], 60)
    if diff.returncode != 0:
        unknown("docker diff failed")
    roots, added = git_roots_from_diff(diff.stdout.decode("utf-8", "replace"))
    volume_repos = []
    budget = [200000]
    for mount in info.get("Mounts") or []:
        # Only anonymous volumes die with docker rm -v; binds and named volumes survive it.
        if mount.get("Type") != "volume" or not HEX64.fullmatch(str(mount.get("Name") or "")):
            continue
        source = str(mount.get("Source") or "")
        if not source or not os.path.isdir(source):
            unknown("anonymous volume " + str(mount.get("Name"))[:12] + " is not readable")
        try:
            volume_repos += git_roots_in_volume(source, budget)
        except Exception as error:
            unknown("anonymous volume scan failed: " + str(error)[:200])
    if not roots and not volume_repos:
        answer({"state": "clean", "detail": "no git repository in the writable layer or anonymous volumes"})
    if "/" in roots:
        unknown("a repository sits at the container root")
    if len(roots) + len(volume_repos) > int(request["maxRepos"]):
        unknown(str(len(roots) + len(volume_repos)) + " repositories exceed the probe limit")

    image = str(info.get("Image") or "")
    user = str((info.get("Config") or {}).get("User") or "")
    if not image:
        unknown("container image is unknown")
    driver = info.get("GraphDriver") or {}
    upper = (driver.get("Data") or {}).get("UpperDir") if driver.get("Name") in ("overlay2", "overlay") else None
    runs = [sandbox(docker, cid, image, user, path, request) for path in volume_repos]
    scratch = None
    try:
        for root in sorted(roots):
            direct = upper + root if upper and root in added else None
            if direct and os.path.isdir(direct):
                runs.append(sandbox(docker, cid, image, user, direct, request))
                continue
            if scratch is None:
                # Copies only ever land on the VM data disk, never the RAM-backed root or /tmp.
                volume = request["scratchVolume"]
                if not os.path.isdir(volume) or not request["scratchRoot"].startswith(volume.rstrip("/") + "/"):
                    unknown("the VM scratch disk " + volume + " is unavailable for a git check copy")
                if shutil.disk_usage(volume).free - int(request["maxCopyBytes"]) < int(request["minFreeBytesAfterCopy"]):
                    unknown("not enough free VM disk to copy " + root + " out for a git check")
                job_dir = os.path.join(request["scratchRoot"], re.sub(r"[^A-Za-z0-9._-]", "_", str(request.get("jobId") or "unknown-job"))[:100])
                os.makedirs(job_dir, mode=0o700, exist_ok=True)
                remove_stale_scratch(job_dir, cid)
                scratch = tempfile.mkdtemp(prefix=cid[:12] + "-", dir=job_dir)
            if remaining() < request["gitSeconds"] + 35:
                unknown("offline git probe deadline reached before " + root + " could be copied out")
            dest = tempfile.mkdtemp(dir=scratch)
            try:
                copied = copy_out(docker, cid, root, dest, int(request["maxCopyBytes"]))
            except Exception as error:
                unknown("could not copy " + root + " out of the container: " + str(error)[:200])
            result = sandbox(docker, cid, image, "0:0", copied, request)
            result["source"] = root
            runs.append(result)
    finally:
        if scratch is not None:
            shutil.rmtree(scratch, ignore_errors=True)
            try:
                os.rmdir(os.path.dirname(scratch))
            except OSError:
                pass
    answer({"state": "probed", "runs": runs})

def entry():
    request = json.loads(sys.stdin.read() or "{}")
    cid = str(request.get("id") or "")
    if not re.fullmatch(r"[0-9a-f]{12,64}", cid):
        unknown("container id is not a docker id")
    docker = shutil.which("docker")
    if not docker:
        unknown("docker is unavailable in the VM")
    budget = int(request.get("deadlineSeconds") or 0)
    if budget <= 0:
        unknown("offline git probe has no deadline")
    CACHE_DIRS[:] = [str(path).rstrip("/") for path in (request.get("cacheDirectories") or []) if str(path).startswith("/") and str(path).rstrip("/")]
    DEADLINE[0] = time.monotonic() + budget
    # One overall deadline: SIGALRM interrupts whatever step is running (docker cp, a sandbox, a scan);
    # the finally blocks below and in main() still delete scratch copies and sandboxes.
    signal.signal(signal.SIGALRM, on_alarm)
    signal.alarm(budget)
    try:
        main(request, docker, cid)
    except Deadline:
        signal.alarm(0)
        unknown("offline git probe passed its " + str(budget) + "s deadline")
    finally:
        signal.alarm(0)
        remove_sandboxes(docker, cid)

entry()
`;

  private readonly options: StoppedAgentContainerGitStateProbeOptions;
  /** Answers per container run; insertion order doubles as age for eviction. */
  private readonly results = new Map<string, { answer: Promise<StoppedAgentContainerGitState>; settledAt: number | null }>();

  constructor(
    private readonly guest: GuestScriptRunnerPort,
    options: Partial<StoppedAgentContainerGitStateProbeOptions> = {},
    private readonly parser = new AgentWorkspaceGitStateParser(),
    private readonly clock: StoppedAgentContainerGitStateClock = { now: () => Date.now() },
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  probe(container: AgentContainerInventoryItem): Promise<StoppedAgentContainerGitState> {
    if (container.running) return Promise.resolve({ state: 'unknown', detail: 'container is running' });
    // StartedAt/FinishedAt change on every restart, so a cached answer only ever covers one stopped run.
    const key = `${ container.id }|${ container.startedAt ?? '' }|${ container.finishedAt ?? container.finishedAtMs ?? '' }`;
    const cached = this.results.get(key);
    if (cached && !this.expired(cached.settledAt)) return cached.answer;
    this.results.delete(key);
    const entry: { answer: Promise<StoppedAgentContainerGitState>; settledAt: number | null } = { answer: this.inspect(container), settledAt: null };
    // Only `unknown` answers get a settle time and so expire; clean and unpushed-work stay for the run.
    void entry.answer.then(result => {
      if (result.state === 'unknown') entry.settledAt = this.clock.now();
    });
    this.results.set(key, entry);
    this.evictOldest();

    return entry.answer;
  }

  private expired(settledAt: number | null): boolean {
    return settledAt !== null && this.clock.now() - settledAt >= this.options.unknownRetryMs;
  }

  private evictOldest(): void {
    while (this.results.size > Math.max(1, this.options.maxCachedResults)) {
      const oldest = this.results.keys().next().value;
      if (oldest === undefined) return;
      this.results.delete(oldest);
    }
  }

  private async inspect(container: AgentContainerInventoryItem): Promise<StoppedAgentContainerGitState> {
    const request = {
      id:                    container.id,
      jobId:                 container.labels['com.sulla.job-id'] ?? null,
      scratchVolume:         this.options.scratchVolume,
      scratchRoot:           this.options.scratchRoot,
      maxRepos:              this.options.maxRepos,
      maxCopyBytes:          this.options.maxCopyBytes,
      minFreeBytesAfterCopy: this.options.minFreeBytesAfterCopy,
      gitSeconds:            this.options.gitSeconds,
      deadlineSeconds:       this.guestDeadlineSeconds(),
      cacheDirectories:      this.options.cacheDirectories,
      script:                AGENT_WORKSPACE_GIT_STATE_SCRIPT,
      wrapper:               AGENT_WORKSPACE_GIT_STATE_WRAPPER,
    };
    let decoded: Record<string, any>;
    try {
      const output = await this.guest.run(['python3', '-I', '-c', StoppedAgentContainerGitStateProbe.SCRIPT], JSON.stringify(request), this.options.timeoutMs);
      decoded = JSON.parse(output);
    } catch (error) {
      return { state: 'unknown', detail: `offline git probe failed: ${ String(error).slice(0, 300) }` };
    }
    if (decoded?.state === 'clean') return { state: 'clean', detail: String(decoded.detail ?? 'clean') };
    if (decoded?.state !== 'probed' || !Array.isArray(decoded.runs)) {
      return { state: 'unknown', detail: String(decoded?.detail ?? 'offline git probe returned no result') };
    }

    return this.judge(decoded.runs);
  }

  /** The guest's own deadline: below the caller's timeout by the reserve, never under 10 s. */
  private guestDeadlineSeconds(): number {
    return Math.max(10, Math.floor((this.options.timeoutMs - this.options.guestReserveMs) / 1000));
  }

  /** Every repository must be counted clean; any proven work wins over unknowns so it is reported as such. */
  private judge(runs: Array<Record<string, unknown>>): StoppedAgentContainerGitState {
    const atRisk: string[] = [];
    const unknown: string[] = [];
    let clean = 0;
    for (const run of runs) {
      const source = String(run.source ?? '(unknown path)');
      if (typeof run.stdout !== 'string') {
        unknown.push(`${ source }: ${ String(run.error ?? 'no output') }`);
        continue;
      }
      const scan = this.parser.parse(run.stdout);
      if (!scan.completed || scan.scanErrors.length || scan.unknownCounts.length || !scan.repos.length) {
        unknown.push(`${ source }: git state could not be counted`);
        continue;
      }
      for (const repo of scan.repos) {
        if (repo.dirtyFiles === 0 && repo.unpushedCommits === 0) clean++;
        else atRisk.push(`${ source } branch ${ repo.branch ?? '(detached)' } ${ repo.unpushedCommits } unpushed commits/stashes, ${ repo.dirtyFiles } dirty files`);
      }
    }
    if (atRisk.length) return { state: 'unpushed-work', detail: atRisk.join('; ') };
    if (unknown.length || !runs.length) return { state: 'unknown', detail: unknown.join('; ') || 'no repository was probed' };

    return { state: 'clean', detail: `${ clean } repositories proven clean offline` };
  }
}
