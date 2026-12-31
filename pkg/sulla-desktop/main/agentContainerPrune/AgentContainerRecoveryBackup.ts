// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerRecoveryBackupPort } from './AgentContainerRemover';
import type { AgentContainerInventoryItem, AgentContainerRecoveryBackupFailureCode } from './AgentContainerPruneTypes';
import type { GuestScriptRunnerPort } from './GuestConversationWorkspaceRemover';
import type { StoppedAgentContainerGitStatePort } from './StoppedAgentContainerGitStateProbe';
import { DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_ROOT } from './AgentContainerPruneConfig';

export const RECOVERY_BACKUP_FAILURE_MARKER = 'SULLA_BACKUP_FAILURE=';

/** Typed failure returned by the recovery-backup guest script so callers never string-match error text. */
export class AgentContainerRecoveryBackupError extends Error {
  constructor(
    message: string,
    readonly failureCode: AgentContainerRecoveryBackupFailureCode = 'unknown',
  ) {
    super(message);
    this.name = 'AgentContainerRecoveryBackupError';
  }
}

export interface AgentContainerRecoveryBackupResult {
  path: string;
  repositories: number;
}

export interface AgentContainerRecoveryBackupOptions {
  /** The VM data disk every backup (and its staging copy) lives on; never the RAM-backed root or /tmp. */
  dataVolume: string;
  backupRoot: string;
  /** The guest command's timeout; the script's own SIGALRM deadline is `guestReserveMs` below it. */
  timeoutMs: number;
  guestReserveMs: number;
  /** Most repository bytes one backup may copy out of the container, over all its repositories. */
  maxCopyBytes: number;
  /** The data disk must keep at least this much free after the worst-case copy and artifacts, or no backup is taken. */
  minFreeBytesAfterCopy: number;
  gitSeconds: number;
}

const DEFAULT_OPTIONS: AgentContainerRecoveryBackupOptions = {
  dataVolume:            '/mnt/data',
  backupRoot:            DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_ROOT,
  timeoutMs:             5 * 60_000,
  guestReserveMs:        30_000,
  maxCopyBytes:          1024 ** 3,
  minFreeBytesAfterCopy: 5 * 1024 ** 3,
  gitSeconds:            120,
};

/**
 * A verified, persistent backup of git refs and dirty working files before removing an unsafe layer.
 * The repositories are copied out of the stopped container onto the VM data disk, owned by the
 * guest user, and git runs in a sandbox of the container's own image AS THAT SAME USER (the agent
 * image's default user cannot write the 0700 staging directory with every capability dropped),
 * with no network, a read-only root, no capabilities and a label naming the container. The script
 * refuses (so the container is kept) when the data disk lacks headroom for the capped copy, stops at
 * its own deadline, and always removes its staging directory and sandboxes; leftovers from a killed
 * earlier run (stale `.staging-*` directories, labelled sandboxes) are removed when the next run starts.
 */
export class AgentContainerRecoveryBackup implements AgentContainerRecoveryBackupPort {
  static readonly SANDBOX_LABEL = 'com.sulla.recovery-backup-for';
  private readonly options: AgentContainerRecoveryBackupOptions;

  constructor(
    private readonly guest: GuestScriptRunnerPort,
    private readonly roots: Pick<StoppedAgentContainerGitStatePort, 'listGitRoots'>,
    options: Partial<AgentContainerRecoveryBackupOptions> = {},
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  async create(container: AgentContainerInventoryItem): Promise<AgentContainerRecoveryBackupResult> {
    if (container.running || !container.id) throw new Error('only a stopped, identified agent container can be backed up');
    const listing = await this.roots.listGitRoots(container);
    if (listing.state !== 'listed' || listing.roots.length === 0) {
      throw new Error(`repository roots could not be completely listed: ${ listing.state === 'unknown' ? listing.detail : 'no repositories found' }`);
    }
    const { backupRoot } = this.options;
    const output = await this.guest.run(['python3', '-I', '-c', AgentContainerRecoveryBackup.SCRIPT], JSON.stringify(this.request(container, listing.roots)), this.options.timeoutMs);
    let result: unknown;
    try { result = JSON.parse(output) } catch { throw new Error('backup command returned invalid JSON') }
    if (!result || typeof result !== 'object') throw new Error('backup command returned no result');
    const value = result as Record<string, unknown>;
    if (value.status !== 'verified' || typeof value.path !== 'string' || !value.path.startsWith(`${ backupRoot }/`) ||
      !Number.isSafeInteger(value.repositories) || Number(value.repositories) !== listing.roots.length) {
      const errorMessage = typeof value.error === 'string' && value.error.trim()
        ? value.error.trim()
        : 'bundle and dirty-file archive verification failed';
      throw new AgentContainerRecoveryBackupError(errorMessage, AgentContainerRecoveryBackup.parseFailureCode(value.failureCode));
    }
    return { path: value.path, repositories: Number(value.repositories) };
  }

  private static readonly KNOWN_FAILURE_CODES: ReadonlySet<AgentContainerRecoveryBackupFailureCode> = new Set([
    'headroom', 'copy-cap', 'bundle-create', 'bundle-verify', 'diff', 'ls-files', 'status', 'timeout', 'unknown',
  ]);

  private static parseFailureCode(value: unknown): AgentContainerRecoveryBackupFailureCode {
    return typeof value === 'string' && AgentContainerRecoveryBackup.KNOWN_FAILURE_CODES.has(value as AgentContainerRecoveryBackupFailureCode)
      ? value as AgentContainerRecoveryBackupFailureCode
      : 'unknown';
  }

  /** Deletes one finished backup directory directly under the backup root (never anything else). */
  async discard(path: string): Promise<void> {
    const { backupRoot } = this.options;
    const name = path.slice(backupRoot.length + 1);
    if (!path.startsWith(`${ backupRoot }/`) || !name || name.includes('/') || name.startsWith('.')) {
      throw new Error('refusing to delete a path outside the recovery backup root');
    }
    const output = await this.guest.run(['python3', '-I', '-c', AgentContainerRecoveryBackup.DISCARD_SCRIPT], JSON.stringify({ path, backupRoot, dataVolume: this.options.dataVolume }), 60_000);
    if (output.trim() !== 'discarded') throw new Error(`recovery backup could not be deleted: ${ output.trim().slice(0, 200) }`);
  }

  private request(container: AgentContainerInventoryItem, roots: string[]): Record<string, unknown> {
    const { dataVolume, backupRoot, maxCopyBytes, minFreeBytesAfterCopy, gitSeconds, timeoutMs } = this.options;

    return {
      id:                 container.id,
      name:               container.name,
      roots,
      dataVolume,
      backupRoot,
      maxCopyBytes,
      minFreeBytesAfterCopy,
      gitSeconds,
      deadlineSeconds:    this.guestDeadlineSeconds(),
      // A staging directory older than a whole guest timeout belongs to a run that is certainly dead.
      staleStagingSeconds: Math.ceil(timeoutMs / 1000),
      sandboxLabel:       AgentContainerRecoveryBackup.SANDBOX_LABEL,
    };
  }

  /** The script's own deadline: below the guest timeout by the reserve (time to clean up), never under 5 s. */
  private guestDeadlineSeconds(): number {
    return Math.max(5, Math.floor((this.options.timeoutMs - this.options.guestReserveMs) / 1000));
  }

  private static readonly DISCARD_SCRIPT = String.raw`
import json, os, re, shutil, stat, sys
request = json.loads(sys.stdin.read() or "{}")
volume, root, path = str(request.get("dataVolume") or ""), str(request.get("backupRoot") or ""), str(request.get("path") or "")
name = os.path.basename(path)
def verified_backup(directory, name):
    if not re.fullmatch(r".+-[a-f0-9]{12}-[0-9]{1,12}", name):
        return False
    manifest_path = os.path.join(directory, "manifest.json")
    try:
        manifest_info = os.lstat(manifest_path)
        if not stat.S_ISREG(manifest_info.st_mode):
            return False
        with open(manifest_path, "r", encoding="utf-8") as handle:
            manifest = json.load(handle)
        if not isinstance(manifest, dict) or not isinstance(manifest.get("containerId"), str) or not re.fullmatch(r"[a-f0-9]{12,64}", manifest["containerId"]):
            return False
        if not isinstance(manifest.get("createdAt"), int) or manifest["createdAt"] <= 0 or not isinstance(manifest.get("repositories"), list) or not manifest["repositories"]:
            return False
        for index, repository in enumerate(manifest["repositories"], 1):
            if not isinstance(repository, dict):
                return False
            expected = {"bundle": "repo-" + str(index).zfill(2) + ".bundle", "trackedPatch": "repo-" + str(index).zfill(2) + "-tracked.patch", "dirtyFiles": "repo-" + str(index).zfill(2) + "-dirty.tar.gz"}
            for key, filename in expected.items():
                digest_key = {"bundle": "bundleSha256", "trackedPatch": "trackedPatchSha256", "dirtyFiles": "dirtyFilesSha256"}[key]
                if repository.get(key) != filename or not re.fullmatch(r"[a-f0-9]{64}", str(repository.get(digest_key) or "")):
                    return False
                item_info = os.lstat(os.path.join(directory, filename))
                if not stat.S_ISREG(item_info.st_mode):
                    return False
        return True
    except (OSError, ValueError, TypeError):
        return False

try:
    root_info = os.lstat(root)
except OSError:
    root_info = None
if not volume.startswith("/") or not root.startswith(volume.rstrip("/") + "/") or os.path.normpath(root) != root or os.path.dirname(path) != root \
        or name in ("", ".", "..") or "/" in name or name.startswith(".") or root_info is None or not stat.S_ISDIR(root_info.st_mode) \
        or os.path.realpath(root) != root or os.path.islink(path) or not os.path.isdir(path) or os.path.realpath(path) != path \
        or os.path.commonpath([root, path]) != root or not verified_backup(path, name):
    print("refused")
else:
    shutil.rmtree(path)
    print("discarded")
`;

  private static readonly SCRIPT = String.raw`
import hashlib, json, os, re, shutil, signal, stat, subprocess, sys, tarfile, tempfile, time

# Keep .git while staging the repo: git bundle needs every local ref/object. Exclude
# it only from the dirty-file archive below, where refs are already in the bundle.
EXCLUDED = {"node_modules", ".yarncache", "dist", ".cache", "cache", "caches", ".npm", ".pnpm-store", ".yarn", ".turbo", ".vite", "coverage", "__pycache__", ".pytest_cache", ".mypy_cache", "target"}
DIRTY_EXCLUDED = EXCLUDED | {".git"}
SAFE_ID = re.compile(r"[a-f0-9]{12,64}")
# [monotonic deadline]; set once in entry().
DEADLINE = [0.0]
STEP = ["starting"]
STEP_MARKER = "SULLA_BACKUP_STEP="
FAILURE_MARKER = "SULLA_BACKUP_FAILURE="
STEP_FAILURE_CODES = {
    "git bundle create": "bundle-create",
    "git bundle verify": "bundle-verify",
    "git diff": "diff",
    "git ls-files": "ls-files",
    "git status": "status",
}

class Deadline(BaseException):
    pass

class BackupFailure(RuntimeError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code

def on_alarm(signum, frame):
    raise Deadline()

def remaining():
    return DEADLINE[0] - time.monotonic()

def reply(value):
    print(json.dumps(value))
    sys.exit(0)

def reply_failure(code, message):
    sys.stderr.write(FAILURE_MARKER + code + "\n")
    reply({"status": "failed", "failureCode": code, "error": message})

def run(args, timeout):
    return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=max(1, timeout), check=False)

def parse_sandbox_stderr(raw):
    text = raw.decode("utf-8", "replace") if isinstance(raw, (bytes, bytearray)) else str(raw or "")
    step = None
    details = []
    for line in text.splitlines():
        if line.startswith(STEP_MARKER):
            step = line[len(STEP_MARKER):].strip() or step
            details = []
        elif line.strip():
            details.append(line.strip())
    return step, " | ".join(details)[:160]

def own(path):
    # The sandbox runs as the guest user, so the copy it reads must belong to that user too.
    uid, gid = os.getuid(), os.getgid()
    for current, directories, files in os.walk(path):
        for name in directories + files:
            os.lchown(os.path.join(current, name), uid, gid)
    os.lchown(path, uid, gid)

def stream_copy(docker, cid, root, dest, budget):
    # Returns the bytes extracted; dependency/build caches are streamed past, never written.
    if not hasattr(tarfile, "data_filter"):
        raise RuntimeError("safe archive extraction is unavailable")
    with tempfile.TemporaryFile() as err_file:
        proc = subprocess.Popen([docker, "cp", cid + ":" + root, "-"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=err_file)
        total = 0
        try:
            with tarfile.open(fileobj=proc.stdout, mode="r|") as archive:
                for member in archive:
                    parts = member.name.replace("\\", "/").split("/")
                    if any(part == ".." for part in parts):
                        raise RuntimeError("repository archive contains an unsafe path")
                    if any(part in EXCLUDED for part in parts):
                        continue
                    total += max(0, int(member.size))
                    if total > budget:
                        raise BackupFailure("copy-cap", "copy of " + root + " exceeds the " + str(budget) + "-byte backup bound")
                    archive.extract(member, dest, filter="data")
            rc = proc.wait(timeout=30)
            if rc != 0:
                err_file.seek(0)
                detail = " | ".join(line.strip() for line in err_file.read(512).decode("utf-8", "replace").splitlines() if line.strip())[:160]
                raise RuntimeError("docker cp failed for " + root + " (exit " + str(rc) + ")" + (": " + detail if detail else ""))
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
    return total

def remove_sandboxes(docker, label, cid):
    # Every sandbox carries the label of the container it backs up; remove any a killed earlier run left behind.
    try:
        listed = run([docker, "ps", "-aq", "--filter", "label=" + label + "=" + cid], 15)
        ids = [line.strip() for line in listed.stdout.decode("utf-8", "replace").splitlines() if line.strip()]
        if ids:
            run([docker, "rm", "-f"] + ids, 30)
    except Exception:
        pass

def sweep_stale_staging(root, max_age):
    # Staging directories older than a whole guest timeout belong to a run that was killed mid-copy.
    if max_age <= 0:
        return
    cutoff = time.time() - max_age
    try:
        names = os.listdir(root)
    except OSError:
        return
    for name in names:
        if not name.startswith(".staging-"):
            continue
        entry = os.path.join(root, name)
        try:
            info = os.lstat(entry)
            if stat.S_ISDIR(info.st_mode) and info.st_mtime < cutoff:
                shutil.rmtree(entry, ignore_errors=True)
        except OSError:
            pass

def run_git_sandbox(docker, image, label, cid, source, destination, name, repo_path, git_seconds):
    if any(ch in source + destination for ch in ",\n\r\t"):
        raise RuntimeError("backup path cannot be bind-mounted safely")
    budget = min(git_seconds, remaining() - 5)
    if budget < 5:
        raise BackupFailure("timeout", "backup deadline reached before git bundle create of " + repo_path)
    bundle_name = name + ".bundle"
    patch_name = name + "-tracked.patch"
    steps = [
        ("git bundle create", "git -c safe.directory='*' -C /source bundle create /backup/" + bundle_name + " --all HEAD"),
        ("git bundle verify", "git -c safe.directory='*' -C /source bundle verify /backup/" + bundle_name + " >/dev/null"),
        ("git diff", "git -c safe.directory='*' -C /source diff --binary HEAD > /backup/" + patch_name),
        ("git ls-files", "git -c safe.directory='*' -C /source ls-files -z --cached > /backup/" + name + "-tracked.list"),
        ("git status", "git -c safe.directory='*' -C /source status --porcelain -z --untracked-files=all"),
    ]
    script = "set -e; export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0; " + "; ".join(
        "echo '" + STEP_MARKER + step_name + "' >&2; " + command for step_name, command in steps
    )
    user = str(os.getuid()) + ":" + str(os.getgid())
    try:
        result = run([docker, "run", "--rm", "--pull", "never", "--label", label + "=" + cid, "--user", user,
            "--network", "none", "--read-only", "--tmpfs", "/tmp", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
            "--pids-limit", "128", "--env", "HOME=/tmp",
            "--mount", "type=bind,source=" + source + ",target=/source,readonly",
            "--mount", "type=bind,source=" + destination + ",target=/backup",
            "--entrypoint", "sh", image, "-c", script], budget)
    except subprocess.TimeoutExpired as error:
        step, detail = parse_sandbox_stderr(error.stderr)
        label_step = step or "sandboxed git"
        raise BackupFailure("timeout", label_step + " timed out after " + str(int(budget)) + "s for " + repo_path + (": " + detail if detail else ""))
    if result.returncode != 0:
        step, detail = parse_sandbox_stderr(result.stderr)
        label_step = step or "sandboxed git run"
        code = STEP_FAILURE_CODES.get(step, "unknown")
        raise BackupFailure(code, label_step + " failed for " + repo_path + " (exit " + str(result.returncode) + ")" + (": " + detail if detail else ""))
    return result.stdout

def dirty_paths(status):
    # git status --porcelain -z: "XY path\0"; a rename or copy is "XY new\0old\0", and its source entry is skipped.
    paths = []
    entries = status.split(b"\0")
    index = 0
    while index < len(entries):
        entry = entries[index]
        index += 1
        if len(entry) < 4:
            continue
        if b"R" in entry[:2] or b"C" in entry[:2]:
            index += 1
        raw = entry[3:]
        try:
            value = os.fsdecode(raw)
        except Exception:
            raise RuntimeError("dirty path is not a valid filesystem name")
        if not value or os.path.isabs(value):
            raise RuntimeError("dirty path is unsafe")
        parts = value.replace("\\", "/").split("/")
        if any(part in ("", ".", "..") for part in parts) or any(part in DIRTY_EXCLUDED for part in parts):
            continue
        paths.append(value)
    return sorted(set(paths))

def make_dirty_tar(repo, path, status, tracked_file):
    root = os.path.realpath(repo)
    with open(tracked_file, "rb") as handle:
        tracked = {os.fsdecode(value) for value in handle.read().split(b"\0") if value}
    paths = set(dirty_paths(status))
    # Git's ordinary untracked report omits ignored-but-user-created files. Add every non-index
    # file too, while pruning dependency/build caches explicitly and never following symlinks.
    for current, directories, files in os.walk(repo, topdown=True, followlinks=False):
        directories[:] = [name for name in directories if name not in DIRTY_EXCLUDED]
        for name in tuple(directories):
            candidate = os.path.join(current, name)
            if os.path.islink(candidate):
                relative = os.path.relpath(candidate, repo).replace(os.sep, "/")
                if relative not in tracked:
                    paths.add(relative)
                directories.remove(name)
        for name in files:
            candidate = os.path.join(current, name)
            relative = os.path.relpath(candidate, repo).replace(os.sep, "/")
            if relative not in tracked and name not in EXCLUDED:
                paths.add(relative)
    with tarfile.open(path, "w:gz") as archive:
        for relative in sorted(paths):
            parts = relative.split("/")
            if any(part in DIRTY_EXCLUDED for part in parts):
                continue
            candidate = os.path.join(repo, *relative.split("/"))
            try:
                info = os.lstat(candidate)
                parent = os.path.realpath(os.path.dirname(candidate))
                if os.path.commonpath((root, parent)) != root or not (stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)):
                    continue
                archive.add(candidate, arcname=relative, recursive=False)
            except FileNotFoundError:
                # Deletions are represented in tracked.patch; no file content exists to archive.
                continue
    with tarfile.open(path, "r:gz") as archive:
        for member in archive:
            if member.name.startswith("/") or ".." in member.name.split("/"):
                raise RuntimeError("dirty-file tar contains an unsafe member")
            if member.isfile():
                stream = archive.extractfile(member)
                if stream is None:
                    raise RuntimeError("dirty-file tar member could not be read")
                while stream.read(1024 * 1024):
                    pass

def digest(path):
    value = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()

def main(request, docker, cid):
    volume = str(request.get("dataVolume") or "")
    root = str(request.get("backupRoot") or "")
    label = str(request.get("sandboxLabel") or "")
    if not volume.startswith("/") or os.path.normpath(volume) != volume or not root.startswith(volume.rstrip("/") + "/") or os.path.normpath(root) != root:
        reply_failure("unknown", "backup root is not on the VM data disk")
    if not os.path.isdir(volume) or os.path.realpath(volume) != volume:
        reply_failure("unknown", "VM data disk is unavailable")
    if not re.fullmatch(r"[a-z0-9.-]+", label):
        reply_failure("unknown", "sandbox label is invalid")
    max_copy = int(request.get("maxCopyBytes") or 0)
    min_free = int(request.get("minFreeBytesAfterCopy") or 0)
    git_seconds = int(request.get("gitSeconds") or 0)
    if max_copy <= 0 or min_free <= 0 or git_seconds <= 0:
        reply_failure("unknown", "backup limits are missing")
    os.makedirs(root, mode=0o700, exist_ok=True)
    if os.path.realpath(root) != root:
        reply_failure("unknown", "backup root resolves through a symlink")
    remove_sandboxes(docker, label, cid)
    sweep_stale_staging(root, int(request.get("staleStagingSeconds") or 0))
    # Worst case on disk: the capped copy plus its bundle, patch and dirty-file archive (each at most
    # the copy's size); the data disk must still keep its reserve after that, or nothing is copied.
    STEP[0] = "checking disk headroom"
    free = shutil.disk_usage(volume).free
    needed = 2 * max_copy + min_free
    if free < needed:
        reply_failure("headroom", "headroom refusal: not enough free space on the VM data disk for a recovery backup (" + str(free) + " bytes free, need " + str(needed) + ")")
    STEP[0] = "inspecting container"
    info_result = run([docker, "inspect", "--type", "container", cid], 15)
    if info_result.returncode != 0:
        reply_failure("unknown", "container could not be inspected")
    info = json.loads(info_result.stdout)[0]
    state = info.get("State") or {}
    if state.get("Running") or state.get("Restarting") or state.get("Paused"):
        reply_failure("unknown", "container is not stopped")
    image = str(info.get("Image") or "")
    roots = request.get("roots")
    if not image or not isinstance(roots, list) or not roots or any(not isinstance(p, str) or not p.startswith("/") or "\n" in p or "\r" in p for p in roots):
        reply_failure("unknown", "container image or repository list is invalid")
    job = re.sub(r"[^A-Za-z0-9._-]", "_", str((info.get("Config") or {}).get("Labels", {}).get("com.sulla.job-id") or "unknown-job"))[:100].lstrip(".") or "unknown-job"
    final = os.path.join(root, job + "-" + cid[:12] + "-" + str(int(time.time())))
    stage = tempfile.mkdtemp(prefix=".staging-" + cid[:12] + "-", dir=root)
    try:
        os.chmod(stage, 0o700)
        manifest = {"containerId": cid, "containerName": str(request.get("name") or ""), "createdAt": int(time.time()), "repositories": []}
        copied_total = 0
        for index, repo_path in enumerate(roots):
            name = "repo-" + str(index + 1).zfill(2)
            copy_dir = os.path.join(stage, ".copy-" + name)
            os.mkdir(copy_dir, 0o700)
            STEP[0] = "copying " + repo_path
            copied_total += stream_copy(docker, cid, repo_path, copy_dir, max_copy - copied_total)
            repo = os.path.join(copy_dir, os.path.basename(repo_path.rstrip("/")))
            if not os.path.isdir(repo) or not os.path.exists(os.path.join(repo, ".git")):
                raise RuntimeError("repository copy is incomplete")
            STEP[0] = "preparing sandbox for " + repo_path
            own(copy_dir)
            STEP[0] = "running git sandbox for " + repo_path
            output = run_git_sandbox(docker, image, label, cid, repo, stage, name, repo_path, git_seconds)
            bundle = os.path.join(stage, name + ".bundle")
            patch = os.path.join(stage, name + "-tracked.patch")
            dirty = os.path.join(stage, name + "-dirty.tar.gz")
            tracked = os.path.join(stage, name + "-tracked.list")
            if not os.path.isfile(bundle) or os.path.getsize(bundle) == 0:
                raise RuntimeError("verified git bundle was not written")
            if not os.path.isfile(tracked):
                raise RuntimeError("tracked-file inventory was not written")
            STEP[0] = "archiving dirty files for " + repo_path
            make_dirty_tar(repo, dirty, output, tracked)
            os.unlink(tracked)
            manifest["repositories"].append({"path": repo_path, "bundle": os.path.basename(bundle), "trackedPatch": os.path.basename(patch), "dirtyFiles": os.path.basename(dirty), "bundleSha256": digest(bundle), "trackedPatchSha256": digest(patch), "dirtyFilesSha256": digest(dirty)})
            shutil.rmtree(copy_dir)
        STEP[0] = "writing manifest"
        manifest_path = os.path.join(stage, "manifest.json")
        with open(manifest_path, "x", encoding="utf-8") as handle:
            json.dump(manifest, handle, separators=(",", ":"))
            handle.write("\n")
        os.chmod(manifest_path, 0o600)
        signal.alarm(0)
        os.rename(stage, final)
    except BaseException:
        # Stop the deadline first so SIGALRM cannot cut the cleanup short and leave a partial copy.
        signal.alarm(0)
        shutil.rmtree(stage, ignore_errors=True)
        raise
    reply({"status": "verified", "path": final, "repositories": len(roots)})

def entry():
    request = json.loads(sys.stdin.read() or "{}")
    cid = str(request.get("id") or "")
    if not SAFE_ID.fullmatch(cid):
        reply_failure("unknown", "container id is invalid")
    docker = shutil.which("docker")
    if not docker:
        reply_failure("unknown", "docker is unavailable")
    budget = int(request.get("deadlineSeconds") or 0)
    if budget <= 0:
        reply_failure("unknown", "recovery backup has no deadline")
    DEADLINE[0] = time.monotonic() + budget
    # One overall deadline: SIGALRM interrupts whatever step is running (docker cp, the sandbox, the
    # archive); main() still deletes its staging directory and the sandboxes are removed below.
    signal.signal(signal.SIGALRM, on_alarm)
    signal.alarm(budget)
    try:
        main(request, docker, cid)
    except Deadline:
        signal.alarm(0)
        reply_failure("timeout", "recovery backup passed its " + str(budget) + "s deadline during " + STEP[0])
    except BackupFailure as error:
        signal.alarm(0)
        reply_failure(error.code, str(error)[:300])
    except Exception as error:
        signal.alarm(0)
        reply_failure("unknown", str(error)[:300])
    finally:
        signal.alarm(0)
        remove_sandboxes(docker, str(request.get("sandboxLabel") or ""), cid)

entry()
`;
}
