// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  AgentWorkspaceDirectoryListing,
  AgentWorkspaceGitState,
  AgentWorkspaceGitStateReading,
  AgentWorkspaceRemovalRequest,
  AgentWorkspaceRemovalResult,
} from './AgentContainerPruneTypes';

/** runGuest(args, stdin, timeoutMs) seam; the request JSON goes on stdin so argv never overflows. */
export interface GuestScriptRunnerPort {
  run(args: string[], input: string, timeoutMs: number): Promise<string>;
}

export interface AgentWorkspaceDirectoryPort {
  list(): Promise<AgentWorkspaceDirectoryListing[]>;
  readGitStates(hashes: string[]): Promise<Map<string, AgentWorkspaceGitStateReading>>;
  remove(
    requests: AgentWorkspaceRemovalRequest[],
    budgetMs: number,
    authorizeRename?: (hash: string) => boolean | Promise<boolean>,
  ): Promise<AgentWorkspaceRemovalResult[]>;
}

export const AGENT_WORKSPACE_REMOVE_BATCH_LIMIT = 50;

/**
 * Lists and deletes conversation-workspace directories (<root>/<32-hex hash>) in the guest with
 * bounded python3 runs. Removal first validates the entire tree and container references; the
 * main-process removal gate then checks for a queued wake before a second guest run pins and renames
 * the same directory inode. Docker being unavailable fails closed. Deletion removes the renamed
 * directory through pinned, no-follow directory descriptors.
 */
export class GuestConversationWorkspaceRemover implements AgentWorkspaceDirectoryPort {
  private static readonly LIST_TIMEOUT_MS = 30_000;
  private static readonly REMOVE_OVERHEAD_MS = 30_000;

  private static readonly SCRIPT = String.raw`
import hashlib, json, os, re, shutil, stat, subprocess, sys, time

HASH = re.compile(r"[0-9a-f]{32}")
TRASH = re.compile(r"\.sulla-removing-[0-9a-f]{32}-[0-9]+")
RECEIPT = ".workspace-git-state.json"
RECEIPT_MAX = 262144
TRASH_AGE_S = 600

class Unsafe(Exception):
    pass

class CrossDevice(Exception):
    pass

def open_root(root):
    if not isinstance(root, str) or not os.path.isabs(root) or os.path.normpath(root) != root:
        raise SystemExit(64)
    if os.path.realpath(root) != root:
        raise SystemExit(65)
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    return fd, os.fstat(fd)

def lstat_at(dir_fd, name):
    try:
        return os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
    except FileNotFoundError:
        return None

def open_dir(parent_fd, name, expected):
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)
    opened = os.fstat(fd)
    if (opened.st_dev, opened.st_ino) != (expected.st_dev, expected.st_ino):
        os.close(fd)
        raise Unsafe("entry was replaced while it was opened")
    return fd

def read_receipt(dir_fd):
    try:
        fd = os.open(RECEIPT, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    except FileNotFoundError:
        return None, None
    except OSError as exc:
        return None, "receipt unreadable: " + str(exc.strerror)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            return None, "receipt is not a regular file"
        if info.st_size > RECEIPT_MAX:
            return None, "receipt is too large"
        chunks = []
        total = 0
        while total <= RECEIPT_MAX:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
    finally:
        os.close(fd)
    try:
        return json.loads(b"".join(chunks).decode("utf-8")), None
    except Exception:
        return None, "receipt is not valid JSON"

def legacy_repo(dir_fd):
    workspace = lstat_at(dir_fd, "workspace")
    if workspace is None or not stat.S_ISDIR(workspace.st_mode):
        return False
    child = open_dir(dir_fd, "workspace", workspace)
    try:
        return lstat_at(child, ".git") is not None
    finally:
        os.close(child)

def mount_points():
    points = []
    try:
        with open("/proc/self/mountinfo", "r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                fields = line.split(" ")
                if len(fields) > 4:
                    points.append(re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), fields[4]))
    except OSError:
        return None
    return points

def has_mount_beneath(points, path):
    return any(point == path or point.startswith(path + "/") for point in points)

def shallow(dir_fd, info):
    newest = info.st_mtime_ns
    for name in os.listdir(dir_fd):
        child = lstat_at(dir_fd, name)
        if child is not None:
            newest = max(newest, child.st_mtime_ns)
    return newest

def measure(dir_fd, dev, totals):
    for name in os.listdir(dir_fd):
        info = lstat_at(dir_fd, name)
        if info is None:
            continue
        if info.st_dev != dev:
            raise CrossDevice()
        totals["bytes"] += getattr(info, "st_blocks", 0) * 512
        totals["newest"] = max(totals["newest"], info.st_mtime_ns)
        if stat.S_ISDIR(info.st_mode):
            child = open_dir(dir_fd, name, info)
            try:
                measure(child, dev, totals)
            finally:
                os.close(child)

def purge(dir_fd, dev):
    # No-follow: symlinks and special files are unlinked, never traversed.
    for name in os.listdir(dir_fd):
        info = lstat_at(dir_fd, name)
        if info is None:
            continue
        if info.st_dev != dev:
            raise CrossDevice()
        if stat.S_ISDIR(info.st_mode):
            child = open_dir(dir_fd, name, info)
            try:
                purge(child, dev)
            finally:
                os.close(child)
            os.rmdir(name, dir_fd=dir_fd)
        else:
            os.unlink(name, dir_fd=dir_fd)

def docker_references(docker, root, hash_value):
    # True/False when known; None when Docker cannot answer (callers fail closed).
    if not docker:
        return None
    try:
        listed = subprocess.run([docker, "ps", "-aq", "--no-trunc"], stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15, check=False)
        if listed.returncode != 0:
            return None
        ids = [value for value in listed.stdout.decode("utf-8", "replace").split() if re.fullmatch(r"[0-9a-f]{12,64}", value)]
        if not ids:
            return False
        inspected = subprocess.run([docker, "inspect", "--format", "{{json .Config.Labels}}{{range .Mounts}}\t{{.Source}}{{end}}"] + ids,
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15, check=False)
        if inspected.returncode != 0:
            return None
        path = os.path.join(root, hash_value)
        for line in inspected.stdout.decode("utf-8", "replace").splitlines():
            parts = line.split("\t")
            try:
                labels = json.loads(parts[0]) or {}
            except Exception:
                return None
            if labels.get("com.sulla.persistence-hash") == hash_value:
                return True
            thread = labels.get("com.sulla.thread-id")
            if isinstance(thread, str) and thread and hashlib.sha256(thread.encode("utf-8")).hexdigest()[:32] == hash_value:
                return True
            for source in parts[1:]:
                source = os.path.normpath(source.strip()) if source.strip() else ""
                if source and (source == path or source.startswith(path + "/")):
                    return True
        return False
    except Exception:
        return None

def gitstate_fields(receipt, error):
    return {"gitState": receipt, "gitStateError": error}

def list_mode(request):
    root = request["root"]
    root_fd, root_info = open_root(root)
    entries = []
    errors = []
    try:
        for name in sorted(os.listdir(root_fd)):
            if not HASH.fullmatch(name):
                continue
            try:
                info = lstat_at(root_fd, name)
                if info is None:
                    continue
                if not stat.S_ISDIR(info.st_mode) or info.st_dev != root_info.st_dev:
                    entries.append({"hash": name, "unsafe": True, "legacyRepoPresent": False, "newestShallowMtimeMs": None, "gitState": None, "gitStateError": None})
                    continue
                fd = open_dir(root_fd, name, info)
                try:
                    receipt, error = read_receipt(fd)
                    entries.append({"hash": name, "unsafe": False, "legacyRepoPresent": legacy_repo(fd),
                        "newestShallowMtimeMs": shallow(fd, info) // 1000000, "gitState": receipt, "gitStateError": error})
                finally:
                    os.close(fd)
            except Exception as exc:
                errors.append(name + ": " + str(exc))
                entries.append({"hash": name, "unsafe": True, "legacyRepoPresent": False, "newestShallowMtimeMs": None, "gitState": None, "gitStateError": None})
    finally:
        os.close(root_fd)
    return {"entries": entries, "errors": errors}

def receipts_mode(request):
    root_fd, root_info = open_root(request["root"])
    results = []
    try:
        for hash_value in request.get("hashes", []):
            if not isinstance(hash_value, str) or not HASH.fullmatch(hash_value):
                results.append({"hash": str(hash_value), "gitState": None, "gitStateError": "invalid hash"})
                continue
            info = lstat_at(root_fd, hash_value)
            if info is None or not stat.S_ISDIR(info.st_mode):
                results.append({"hash": hash_value, "gitState": None, "gitStateError": "workspace directory missing"})
                continue
            fd = open_dir(root_fd, hash_value, info)
            try:
                receipt, error = read_receipt(fd)
            finally:
                os.close(fd)
            results.append({"hash": hash_value, "gitState": receipt, "gitStateError": error})
    finally:
        os.close(root_fd)
    return {"results": results}

def purge_trash(root_fd, root_info, now):
    for name in os.listdir(root_fd):
        if not TRASH.fullmatch(name):
            continue
        info = lstat_at(root_fd, name)
        if info is None or not stat.S_ISDIR(info.st_mode) or info.st_dev != root_info.st_dev:
            continue
        if now - info.st_ctime < TRASH_AGE_S:
            continue
        try:
            fd = open_dir(root_fd, name, info)
            try:
                purge(fd, root_info.st_dev)
            finally:
                os.close(fd)
            os.rmdir(name, dir_fd=root_fd)
        except Exception:
            pass

def validate_one(root, root_fd, root_info, item, docker, mounts):
    hash_value = item.get("hash")
    result = {"hash": str(hash_value), "removed": False, "skippedReason": None, "bytes": 0, "gitState": None, "gitStateError": None}
    def skip(reason):
        result["skippedReason"] = reason
        return result
    if not isinstance(hash_value, str) or not HASH.fullmatch(hash_value):
        return skip("invalid-hash")
    cutoff = item.get("notModifiedAfterMs")
    if not isinstance(cutoff, int) or cutoff <= 0:
        return skip("invalid-cutoff")
    path = os.path.join(root, hash_value)
    if os.path.dirname(path) != root:
        return skip("invalid-hash")
    info = lstat_at(root_fd, hash_value)
    if info is None:
        return skip("missing")
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        return skip("unsafe-entry")
    if info.st_dev != root_info.st_dev or mounts is None or has_mount_beneath(mounts, path):
        return skip("mount-point")
    fd = open_dir(root_fd, hash_value, info)
    try:
        if os.path.realpath(path) != path:
            return skip("path-moved")
        if legacy_repo(fd):
            return skip("legacy-repo-present")
        totals = {"bytes": getattr(info, "st_blocks", 0) * 512, "newest": info.st_mtime_ns}
        try:
            measure(fd, info.st_dev, totals)
        except CrossDevice:
            return skip("mount-point")
        if totals["newest"] > cutoff * 1000000:
            return skip("recently-modified")
        result["bytes"] = totals["bytes"]
        receipt, error = read_receipt(fd)
        result["gitState"] = receipt
        result["gitStateError"] = error
        references = docker_references(docker, root, hash_value)
        if references is None:
            return skip("docker-unavailable")
        if references:
            return skip("container-references-workspace")
        result["validation"] = {"device": info.st_dev, "inode": info.st_ino}
        return result
    finally:
        os.close(fd)

def rename_one(root, root_fd, root_info, item, docker, mounts):
    hash_value = item.get("hash")
    result = {"hash": str(hash_value), "removed": False, "skippedReason": None, "bytes": 0, "gitState": None, "gitStateError": None}
    def skip(reason):
        result["skippedReason"] = reason
        return result
    if not isinstance(hash_value, str) or not HASH.fullmatch(hash_value):
        return skip("invalid-hash")
    validation = item.get("validation")
    if not isinstance(validation, dict):
        return skip("validation-missing")
    expected_device = validation.get("device")
    expected_inode = validation.get("inode")
    if not isinstance(expected_device, int) or not isinstance(expected_inode, int):
        return skip("validation-invalid")
    path = os.path.join(root, hash_value)
    info = lstat_at(root_fd, hash_value)
    if info is None:
        return skip("missing")
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        return skip("unsafe-entry")
    if (info.st_dev, info.st_ino) != (expected_device, expected_inode):
        return skip("path-replaced")
    if info.st_dev != root_info.st_dev or mounts is None or has_mount_beneath(mounts, path):
        return skip("mount-point")
    fd = open_dir(root_fd, hash_value, info)
    try:
        if os.path.realpath(path) != path:
            return skip("path-moved")
        if legacy_repo(fd):
            return skip("legacy-repo-present")
        result["bytes"] = item.get("bytes", 0) if isinstance(item.get("bytes"), int) else 0
        receipt, error = read_receipt(fd)
        result["gitState"] = receipt
        result["gitStateError"] = error
        references = docker_references(docker, root, hash_value)
        if references is None:
            return skip("docker-unavailable")
        if references:
            return skip("container-references-workspace")
        trash = ".sulla-removing-%s-%d" % (hash_value, os.getpid())
        os.rename(hash_value, trash, src_dir_fd=root_fd, dst_dir_fd=root_fd)
        moved = lstat_at(root_fd, trash)
        if moved is None or (moved.st_dev, moved.st_ino) != (info.st_dev, info.st_ino):
            if moved is not None and lstat_at(root_fd, hash_value) is None:
                os.rename(trash, hash_value, src_dir_fd=root_fd, dst_dir_fd=root_fd)
            return skip("path-replaced")
        try:
            purge(fd, info.st_dev)
        except CrossDevice:
            return skip("mount-point")
        os.rmdir(trash, dir_fd=root_fd)
        result["removed"] = True
        return result
    finally:
        os.close(fd)

def validate_mode(request):
    root = request["root"]
    deadline = time.monotonic() + max(1, min(int(request.get("budgetMs", 60000)), 120000)) / 1000.0
    root_fd, root_info = open_root(root)
    docker = shutil.which("docker")
    results = []
    try:
        purge_trash(root_fd, root_info, time.time())
        docker_down = False
        for item in request.get("items", [])[:50]:
            if docker_down:
                results.append({"hash": str(item.get("hash")), "removed": False, "skippedReason": "docker-unavailable", "bytes": 0, "gitState": None, "gitStateError": None})
                continue
            if time.monotonic() > deadline:
                results.append({"hash": str(item.get("hash")), "removed": False, "skippedReason": "time-budget-exhausted", "bytes": 0, "gitState": None, "gitStateError": None})
                continue
            try:
                outcome = validate_one(root, root_fd, root_info, item, docker, mount_points())
            except Exception as exc:
                outcome = {"hash": str(item.get("hash")), "removed": False, "skippedReason": "validate-failed: " + str(exc)[:200], "bytes": 0, "gitState": None, "gitStateError": None}
            if outcome["skippedReason"] == "docker-unavailable":
                docker_down = True
            results.append(outcome)
    finally:
        os.close(root_fd)
    return {"results": results}

def rename_mode(request):
    root_fd, root_info = open_root(request["root"])
    docker = shutil.which("docker")
    results = []
    try:
        for item in request.get("items", [])[:50]:
            try:
                results.append(rename_one(request["root"], root_fd, root_info, item, docker, mount_points()))
            except Exception as exc:
                results.append({"hash": str(item.get("hash")), "removed": False, "skippedReason": "remove-failed: " + str(exc)[:200], "bytes": 0, "gitState": None, "gitStateError": None})
    finally:
        os.close(root_fd)
    return {"results": results}

def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    request = json.loads(sys.stdin.read() or "{}")
    handlers = {"list": list_mode, "receipts": receipts_mode, "validate": validate_mode, "rename": rename_mode}
    if mode not in handlers:
        raise SystemExit(64)
    sys.stdout.write(json.dumps(handlers[mode](request)))

main()
`;

  constructor(
    private readonly guest: GuestScriptRunnerPort,
    private readonly root: string,
  ) {}

  async list(): Promise<AgentWorkspaceDirectoryListing[]> {
    const decoded = await this.invoke('list', { root: this.root }, GuestConversationWorkspaceRemover.LIST_TIMEOUT_MS);
    const entries = Array.isArray(decoded.entries) ? decoded.entries : [];

    return entries.flatMap((raw: Record<string, unknown>) => {
      if (typeof raw?.hash !== 'string') return [];
      return [{
        hash:                 raw.hash,
        newestShallowMtimeMs: this.positiveMtime(raw.newestShallowMtimeMs),
        legacyRepoPresent:    raw.legacyRepoPresent !== false,
        unsafe:               raw.unsafe !== false,
        ...this.gitStateReading(raw.gitState, raw.gitStateError),
      }];
    });
  }

  async readGitStates(hashes: string[]): Promise<Map<string, AgentWorkspaceGitStateReading>> {
    const readings = new Map<string, AgentWorkspaceGitStateReading>();
    if (!hashes.length) return readings;
    const decoded = await this.invoke('receipts', { root: this.root, hashes }, GuestConversationWorkspaceRemover.LIST_TIMEOUT_MS);
    for (const raw of Array.isArray(decoded.results) ? decoded.results : []) {
      if (typeof raw?.hash === 'string') readings.set(raw.hash, this.gitStateReading(raw.gitState, raw.gitStateError));
    }

    return readings;
  }

  async remove(
    requests: AgentWorkspaceRemovalRequest[],
    budgetMs: number,
    authorizeRename: (hash: string) => boolean | Promise<boolean> = () => true,
  ): Promise<AgentWorkspaceRemovalResult[]> {
    const items = requests.slice(0, AGENT_WORKSPACE_REMOVE_BATCH_LIMIT)
      .map(request => ({ hash: request.hash, notModifiedAfterMs: Math.floor(request.notModifiedAfterMs) }));
    if (!items.length) return [];
    const boundedBudgetMs = Math.max(1_000, Math.min(budgetMs, 120_000));
    const deadline = Date.now() + boundedBudgetMs;
    const decoded = await this.invoke('validate', { root: this.root, items, budgetMs: boundedBudgetMs },
      boundedBudgetMs + GuestConversationWorkspaceRemover.REMOVE_OVERHEAD_MS);
    const results: AgentWorkspaceRemovalResult[] = [];
    for (const raw of Array.isArray(decoded.results) ? decoded.results : []) {
      if (typeof raw?.hash !== 'string') continue;
      if (typeof raw.skippedReason === 'string' && raw.skippedReason) {
        results.push(this.removalResult(raw));
        continue;
      }
      if (!raw.validation || typeof raw.validation !== 'object') {
        results.push(this.removalResult({ ...raw, skippedReason: 'validation-missing' }));
        continue;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        results.push(this.removalResult({ ...raw, skippedReason: 'time-budget-exhausted' }));
        continue;
      }
      if (!(await authorizeRename(raw.hash))) {
        results.push(this.removalResult({ ...raw, skippedReason: 'workspace-removal-waiter-pending' }));
        continue;
      }

      // The callback runs after the deep mtime scan and the waiter check sits immediately before
      // this guest rename phase. The guest phase pins and revalidates the exact directory inode.
      const finalized = await this.invoke('rename', {
        root: this.root,
        items: [{ hash: raw.hash, validation: raw.validation, bytes: raw.bytes }],
      }, remainingMs + GuestConversationWorkspaceRemover.REMOVE_OVERHEAD_MS);
      const [renamed] = Array.isArray(finalized.results) ? finalized.results : [];
      if (renamed && typeof renamed.hash === 'string') results.push(this.removalResult(renamed));
      else results.push(this.removalResult({ ...raw, skippedReason: 'not-returned' }));
    }

    return results;
  }

  private removalResult(raw: Record<string, unknown>): AgentWorkspaceRemovalResult {
    const bytes = Number(raw.bytes);

    return {
      hash:          String(raw.hash),
      removed:       raw.removed === true,
      skippedReason: raw.removed === true ? null : (typeof raw.skippedReason === 'string' ? raw.skippedReason : 'unknown'),
      bytes:         Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0,
      ...this.gitStateReading(raw.gitState, raw.gitStateError),
    };
  }

  private async invoke(mode: 'list' | 'receipts' | 'validate' | 'rename', request: Record<string, unknown>, timeoutMs: number): Promise<Record<string, any>> {
    const output = await this.guest.run(['python3', '-I', '-c', GuestConversationWorkspaceRemover.SCRIPT, mode], JSON.stringify(request), timeoutMs);
    let decoded: unknown;
    try {
      decoded = JSON.parse(output);
    } catch {
      throw new Error(`Conversation workspace ${ mode } returned invalid JSON`);
    }
    if (!decoded || typeof decoded !== 'object') throw new Error(`Conversation workspace ${ mode } returned no result`);

    return decoded as Record<string, any>;
  }

  /** A finite, positive millisecond mtime; anything else (missing, null, NaN, zero) is unknown. */
  private positiveMtime(raw: unknown): number | null {
    if (raw === null || raw === undefined) return null;
    const mtime = Number(raw);

    return Number.isFinite(mtime) && mtime > 0 ? mtime : null;
  }

  private gitStateReading(raw: unknown, error: unknown): AgentWorkspaceGitStateReading {
    const gitState = this.validGitState(raw);
    if (gitState) return { gitState };
    if (typeof error === 'string' && error) return { gitState: null, gitStateError: error };
    if (raw !== null && raw !== undefined) return { gitState: null, gitStateError: 'receipt has an unexpected shape' };

    return { gitState: null };
  }

  private validGitState(raw: unknown): AgentWorkspaceGitState | null {
    if (!raw || typeof raw !== 'object') return null;
    const value = raw as Record<string, unknown>;
    const version = Number(value.version);
    if (!Number.isSafeInteger(version) || version < 1 || !Array.isArray(value.repos)) return null;
    const repos = value.repos.flatMap((repo: unknown) => {
      if (!repo || typeof repo !== 'object') return [];
      const item = repo as Record<string, unknown>;
      const dirtyFiles = Number(item.dirtyFiles);
      const unpushedCommits = Number(item.unpushedCommits);

      return [{
        path:            typeof item.path === 'string' ? item.path : '(unknown path)',
        branch:          typeof item.branch === 'string' ? item.branch : null,
        head:            typeof item.head === 'string' ? item.head : null,
        // Unreadable counts must not read as clean.
        dirtyFiles:      Number.isSafeInteger(dirtyFiles) && dirtyFiles >= 0 ? dirtyFiles : 1,
        unpushedCommits: Number.isSafeInteger(unpushedCommits) && unpushedCommits >= 0 ? unpushedCommits : 1,
        upstream:        typeof item.upstream === 'string' ? item.upstream : null,
      }];
    });
    const checkedAt = Number(value.checkedAt);
    const taskIndex = Number(value.taskIndex);

    return {
      version,
      checkedAt:     Number.isFinite(checkedAt) ? checkedAt : 0,
      containerName: typeof value.containerName === 'string' ? value.containerName : '',
      jobId:         typeof value.jobId === 'string' && value.jobId ? value.jobId : null,
      taskIndex:     value.taskIndex !== null && Number.isSafeInteger(taskIndex) && taskIndex >= 0 ? taskIndex : null,
      persistenceKind: value.persistenceKind === 'conversation' || value.persistenceKind === 'delegated' ? value.persistenceKind : null,
      repos,
      error:         typeof value.error === 'string' && value.error ? value.error : null,
    };
  }
}
