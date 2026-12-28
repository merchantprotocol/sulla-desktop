// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerInventoryItem } from './AgentContainerPruneTypes';
import type { GuestScriptRunnerPort } from './GuestConversationWorkspaceRemover';
import type { StoppedAgentContainerGitStatePort } from './StoppedAgentContainerGitStateProbe';

export interface AgentContainerRecoveryBackupResult {
  path: string;
  repositories: number;
}

/** A verified, persistent backup of git refs and dirty working files before removing an unsafe layer. */
export class AgentContainerRecoveryBackup {
  static readonly DEFAULT_ROOT = '/mnt/data/sulla-agent-recovery-backups';
  static readonly DEFAULT_TIMEOUT_MS = 5 * 60_000;

  constructor(
    private readonly guest: GuestScriptRunnerPort,
    private readonly roots: Pick<StoppedAgentContainerGitStatePort, 'listGitRoots'>,
    private readonly backupRoot = AgentContainerRecoveryBackup.DEFAULT_ROOT,
    private readonly timeoutMs = AgentContainerRecoveryBackup.DEFAULT_TIMEOUT_MS,
  ) {}

  async create(container: AgentContainerInventoryItem): Promise<AgentContainerRecoveryBackupResult> {
    if (container.running || !container.id) throw new Error('only a stopped, identified agent container can be backed up');
    const listing = await this.roots.listGitRoots(container);
    if (listing.state !== 'listed' || listing.roots.length === 0) {
      throw new Error(`repository roots could not be completely listed: ${ listing.state === 'unknown' ? listing.detail : 'no repositories found' }`);
    }
    const output = await this.guest.run(
      ['python3', '-I', '-c', AgentContainerRecoveryBackup.SCRIPT],
      JSON.stringify({ id: container.id, name: container.name, roots: listing.roots, backupRoot: this.backupRoot }),
      this.timeoutMs,
    );
    let result: unknown;
    try { result = JSON.parse(output) } catch { throw new Error('backup command returned invalid JSON') }
    if (!result || typeof result !== 'object') throw new Error('backup command returned no result');
    const value = result as Record<string, unknown>;
    if (value.status !== 'verified' || typeof value.path !== 'string' || !value.path.startsWith(`${ this.backupRoot }/`) ||
      !Number.isSafeInteger(value.repositories) || Number(value.repositories) !== listing.roots.length) {
      throw new Error(typeof value.error === 'string' ? value.error : 'bundle and dirty-file archive verification failed');
    }
    return { path: value.path, repositories: Number(value.repositories) };
  }

  /** Deletes one finished backup directory directly under the backup root (never anything else). */
  async discard(path: string): Promise<void> {
    if (!path.startsWith(`${ this.backupRoot }/`) || path.slice(this.backupRoot.length + 1).includes('/') || path.endsWith('/.') || path.endsWith('/..')) {
      throw new Error('refusing to delete a path outside the recovery backup root');
    }
    const output = await this.guest.run(['python3', '-I', '-c', AgentContainerRecoveryBackup.DISCARD_SCRIPT], JSON.stringify({ path, backupRoot: this.backupRoot }), 60_000);
    if (output.trim() !== 'discarded') throw new Error(`recovery backup could not be deleted: ${ output.trim().slice(0, 200) }`);
  }

  private static readonly DISCARD_SCRIPT = String.raw`
import json, os, shutil, sys
request = json.loads(sys.stdin.read() or "{}")
root, path = str(request.get("backupRoot") or ""), str(request.get("path") or "")
name = os.path.basename(path)
if not root.startswith("/mnt/data/") or os.path.dirname(path) != root or name in ("", ".", "..") or name.startswith(".") \
        or os.path.realpath(root) != root or os.path.islink(path) or not os.path.isdir(path):
    print("refused")
else:
    shutil.rmtree(path)
    print("discarded")
`;

  private static readonly SCRIPT = String.raw`
import hashlib, json, os, re, shutil, stat, subprocess, sys, tarfile, tempfile, time

DATA_ROOT = "/mnt/data"
# Keep .git while staging the repo: git bundle needs every local ref/object. Exclude
# it only from the dirty-file archive below, where refs are already in the bundle.
EXCLUDED = {"node_modules", ".yarncache", "dist", ".cache", "cache", "caches", ".npm", ".pnpm-store", ".yarn", ".turbo", ".vite", "coverage", "__pycache__", ".pytest_cache", ".mypy_cache", "target"}
DIRTY_EXCLUDED = EXCLUDED | {".git"}
SAFE_ID = re.compile(r"[a-f0-9]{12,64}")
MAX_STREAM_BYTES = 30 * 1024 ** 3

def reply(value):
    print(json.dumps(value))
    sys.exit(0)

def run(args, timeout=180):
    return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout, check=False)

def stream_copy(docker, cid, root, dest):
    proc = subprocess.Popen([docker, "cp", cid + ":" + root, "-"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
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
                if total > MAX_STREAM_BYTES:
                    raise RuntimeError("repository stream exceeds the 30 GiB safety bound")
                if not hasattr(tarfile, "data_filter"):
                    raise RuntimeError("safe archive extraction is unavailable")
                archive.extract(member, dest, filter="data")
        if proc.wait(timeout=30) != 0:
            raise RuntimeError("docker cp failed")
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()

def run_git_sandbox(docker, image, source, destination, name):
    if any(ch in source + destination for ch in ",\n\r\t"):
        raise RuntimeError("backup path cannot be bind-mounted safely")
    bundle_name = name + ".bundle"
    patch_name = name + "-tracked.patch"
    script = "set -e; export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0; " + \
        "git -c safe.directory='*' -C /source bundle create /backup/" + bundle_name + " --all HEAD; " + \
        "git -c safe.directory='*' -C /source bundle verify /backup/" + bundle_name + " >/dev/null; " + \
        "git -c safe.directory='*' -C /source diff --binary HEAD > /backup/" + patch_name + "; " + \
        "git -c safe.directory='*' -C /source ls-files -z --cached > /backup/" + name + "-tracked.list; " + \
        "git -c safe.directory='*' -C /source status --porcelain -z --untracked-files=all"
    result = run([docker, "run", "--rm", "--pull", "never", "--network", "none", "--read-only", "--tmpfs", "/tmp", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "128", "--env", "HOME=/tmp", "--mount", "type=bind,source=" + source + ",target=/source,readonly", "--mount", "type=bind,source=" + destination + ",target=/backup", "--entrypoint", "sh", image, "-c", script], 180)
    if result.returncode != 0:
        raise RuntimeError("sandboxed git bundle, verification, or status failed")
    return result.stdout

def dirty_paths(status):
    paths = []
    for entry in status.split(b"\0"):
        if len(entry) < 4:
            continue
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

def main(request):
    cid = str(request.get("id") or "")
    if not SAFE_ID.fullmatch(cid):
        reply({"status": "failed", "error": "container id is invalid"})
    root = str(request.get("backupRoot") or "")
    if not root.startswith(DATA_ROOT + "/") or os.path.normpath(root) != root:
        reply({"status": "failed", "error": "backup root is not on the VM data disk"})
    if not os.path.isdir(DATA_ROOT) or os.path.realpath(DATA_ROOT) != DATA_ROOT:
        reply({"status": "failed", "error": "VM data disk is unavailable"})
    os.makedirs(root, mode=0o700, exist_ok=True)
    if os.path.realpath(root) != root:
        reply({"status": "failed", "error": "backup root resolves through a symlink"})
    info_result = run(["docker", "inspect", "--type", "container", cid], 15)
    if info_result.returncode != 0:
        reply({"status": "failed", "error": "container could not be inspected"})
    try:
        info = json.loads(info_result.stdout)[0]
        if (info.get("State") or {}).get("Running") or (info.get("State") or {}).get("Restarting") or (info.get("State") or {}).get("Paused"):
            reply({"status": "failed", "error": "container is not stopped"})
        image = str(info.get("Image") or "")
        roots = request.get("roots")
        if not image or not isinstance(roots, list) or not roots or any(not isinstance(p, str) or not p.startswith("/") or "\n" in p or "\r" in p for p in roots):
            reply({"status": "failed", "error": "container image or repository list is invalid"})
        job = re.sub(r"[^A-Za-z0-9._-]", "_", str((info.get("Config") or {}).get("Labels", {}).get("com.sulla.job-id") or "unknown-job"))[:100]
        final = os.path.join(root, job + "-" + cid[:12] + "-" + str(int(time.time())))
        stage = tempfile.mkdtemp(prefix=".staging-" + cid[:12] + "-", dir=root)
        os.chmod(stage, 0o700)
        docker = shutil.which("docker")
        if not docker:
            raise RuntimeError("docker is unavailable")
        manifest = {"containerId": cid, "containerName": str(request.get("name") or ""), "createdAt": int(time.time()), "repositories": []}
        try:
            for index, repo_path in enumerate(roots):
                name = "repo-" + str(index + 1).zfill(2)
                copy_dir = os.path.join(stage, ".copy-" + name)
                os.mkdir(copy_dir, 0o700)
                stream_copy(docker, cid, repo_path, copy_dir)
                repo = os.path.join(copy_dir, os.path.basename(repo_path.rstrip("/")))
                if not os.path.isdir(repo) or not os.path.exists(os.path.join(repo, ".git")):
                    raise RuntimeError("repository copy is incomplete")
                output = run_git_sandbox(docker, image, repo, stage, name)
                bundle = os.path.join(stage, name + ".bundle")
                patch = os.path.join(stage, name + "-tracked.patch")
                dirty = os.path.join(stage, name + "-dirty.tar.gz")
                tracked = os.path.join(stage, name + "-tracked.list")
                if not os.path.isfile(bundle) or os.path.getsize(bundle) == 0:
                    raise RuntimeError("verified git bundle was not written")
                if not os.path.isfile(tracked):
                    raise RuntimeError("tracked-file inventory was not written")
                make_dirty_tar(repo, dirty, output, tracked)
                os.unlink(tracked)
                manifest["repositories"].append({"path": repo_path, "bundle": os.path.basename(bundle), "trackedPatch": os.path.basename(patch), "dirtyFiles": os.path.basename(dirty), "bundleSha256": digest(bundle), "trackedPatchSha256": digest(patch), "dirtyFilesSha256": digest(dirty)})
                shutil.rmtree(copy_dir)
            manifest_path = os.path.join(stage, "manifest.json")
            with open(manifest_path, "x", encoding="utf-8") as handle:
                json.dump(manifest, handle, separators=(",", ":"))
                handle.write("\n")
            os.chmod(manifest_path, 0o600)
            os.rename(stage, final)
        except BaseException:
            shutil.rmtree(stage, ignore_errors=True)
            raise
        reply({"status": "verified", "path": final, "repositories": len(roots)})
    except Exception as error:
        reply({"status": "failed", "error": str(error)[:240]})

try:
    main(json.loads(sys.stdin.read() or "{}"))
except Exception as error:
    reply({"status": "failed", "error": str(error)[:240]})
`;
}
