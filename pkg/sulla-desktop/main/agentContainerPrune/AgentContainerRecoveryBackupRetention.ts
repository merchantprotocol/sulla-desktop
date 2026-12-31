// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_MAX_AGE_MS,
  DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_MAX_TOTAL_BYTES,
  DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_PROTECTED_AGE_MS,
  DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_ROOT,
} from './AgentContainerPruneConfig';

import type { AgentContainerRecoveryBackupPort } from './AgentContainerRemover';
import type { GuestScriptRunnerPort } from './GuestConversationWorkspaceRemover';

export interface AgentContainerRecoveryBackupRetentionRun {
  dryRun: boolean;
  lowDisk: boolean;
  nowMs: number;
  passStartedAtMs: number;
}

export interface AgentContainerRecoveryBackupRetentionResult {
  removedCount: number;
  reclaimedBytes: number;
  keptCount: number;
  wouldDeleteCount: number;
  wouldReclaimBytes: number;
  rejectedCount: number;
  failures: number;
}

export interface AgentContainerRecoveryBackupRetentionPort {
  run(input: AgentContainerRecoveryBackupRetentionRun): Promise<AgentContainerRecoveryBackupRetentionResult>;
}

export interface AgentContainerRecoveryBackupRetentionOptions {
  dataVolume: string;
  backupRoot: string;
  maxAgeMs: number;
  maxTotalBytes: number;
  protectedAgeMs: number;
}

export interface AgentContainerRecoveryBackupRetentionLogger {
  info(message: string): void;
  warn(message: string): void;
}

interface RecoveryBackupEntry {
  name: string;
  path: string;
  realPath: string;
  directory: boolean;
  symlink: boolean;
  verifiedBackup: boolean;
  createdAtMs: number;
  bytes: number;
  error?: string;
}

interface RecoveryBackupListing {
  status: 'ok';
  entries: unknown[];
  failures: Array<{ name?: unknown; error?: unknown }>;
}

const DEFAULT_OPTIONS: AgentContainerRecoveryBackupRetentionOptions = {
  dataVolume:   '/mnt/data',
  backupRoot:   DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_ROOT,
  maxAgeMs:     DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_MAX_AGE_MS,
  maxTotalBytes: DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_MAX_TOTAL_BYTES,
  protectedAgeMs: DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_PROTECTED_AGE_MS,
};

/** Bounds verified recovery snapshots without touching unrelated guest data. */
export class AgentContainerRecoveryBackupRetention implements AgentContainerRecoveryBackupRetentionPort {
  private readonly options: AgentContainerRecoveryBackupRetentionOptions;

  constructor(
    private readonly guest: GuestScriptRunnerPort,
    private readonly backups: Pick<AgentContainerRecoveryBackupPort, 'discard'>,
    private readonly logger: AgentContainerRecoveryBackupRetentionLogger,
    options: Partial<AgentContainerRecoveryBackupRetentionOptions> = {},
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  async run(input: AgentContainerRecoveryBackupRetentionRun): Promise<AgentContainerRecoveryBackupRetentionResult> {
    const listing = await this.list();
    for (const failure of listing.failures) {
      this.logger.warn(`Recovery-backup retention could not inspect directory name=${ this.safeLogValue(failure.name) }: ${ this.safeLogValue(failure.error) }`);
    }

    const entries = listing.entries.map(entry => this.readEntry(entry)).filter((entry): entry is RecoveryBackupEntry => entry !== undefined);
    const rejectedCount = listing.entries.length - entries.length;
    const sorted = entries.sort((left, right) => left.createdAtMs - right.createdAtMs || left.name.localeCompare(right.name));
    const totalBytes = sorted.reduce((total, entry) => total + entry.bytes, 0);
    const planned = this.plan(sorted, totalBytes, input);
    const wouldReclaimBytes = planned.reduce((total, entry) => total + entry.bytes, 0);

    if (input.dryRun) {
      const result = {
        removedCount: 0,
        reclaimedBytes: 0,
        keptCount: sorted.length - planned.length,
        wouldDeleteCount: planned.length,
        wouldReclaimBytes,
        rejectedCount,
        failures: listing.failures.length,
      };
      this.logResult(result, true);

      return result;
    }

    const removed = new Set<string>();
    const attempted = new Set<string>();
    let reclaimedBytes = 0;
    let failureCount = listing.failures.length;
    for (const entry of planned) {
      attempted.add(entry.name);
      if (await this.discard(entry)) {
        removed.add(entry.name);
        reclaimedBytes += entry.bytes;
      } else {
        failureCount++;
      }
    }

    let remainingBytes = totalBytes - reclaimedBytes;
    if (remainingBytes > this.options.maxTotalBytes) {
      for (const entry of sorted) {
        if (remainingBytes <= this.options.maxTotalBytes) break;
        if (attempted.has(entry.name) || !this.canDeleteForCap(entry, input)) continue;
        attempted.add(entry.name);
        if (await this.discard(entry)) {
          removed.add(entry.name);
          reclaimedBytes += entry.bytes;
          remainingBytes -= entry.bytes;
        } else {
          failureCount++;
        }
      }
    }

    const result = {
      removedCount: removed.size,
      reclaimedBytes,
      keptCount: sorted.length - removed.size,
      wouldDeleteCount: 0,
      wouldReclaimBytes: 0,
      rejectedCount,
      failures: failureCount,
    };
    this.logResult(result, false);

    return result;
  }

  private async list(): Promise<RecoveryBackupListing> {
    const output = await this.guest.run(
      ['python3', '-I', '-c', AgentContainerRecoveryBackupRetention.LIST_SCRIPT],
      JSON.stringify({ dataVolume: this.options.dataVolume, backupRoot: this.options.backupRoot }),
      60_000,
    );
    let parsed: unknown;
    try { parsed = JSON.parse(output) } catch { throw new Error('recovery-backup retention listing returned invalid JSON') }
    if (!parsed || typeof parsed !== 'object') throw new Error('recovery-backup retention listing returned no result');
    const listing = parsed as Record<string, unknown>;
    if (listing.status !== 'ok' || !Array.isArray(listing.entries) || !Array.isArray(listing.failures)) {
      throw new Error(typeof listing.error === 'string' ? listing.error : 'recovery-backup retention listing failed');
    }

    return listing as unknown as RecoveryBackupListing;
  }

  private readEntry(value: unknown): RecoveryBackupEntry | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const entry = value as Partial<RecoveryBackupEntry>;
    const { name, path, realPath, directory, symlink, verifiedBackup, createdAtMs, bytes } = entry;
    if (typeof name !== 'string' || !name || name.startsWith('.') || name.includes('/') || name === '..' ||
      typeof path !== 'string' || path !== `${ this.options.backupRoot }/${ name }` ||
      typeof realPath !== 'string' || realPath !== path || directory !== true || symlink !== false || verifiedBackup !== true ||
      !Number.isSafeInteger(createdAtMs) || Number(createdAtMs) <= 0 ||
      !Number.isSafeInteger(bytes) || Number(bytes) < 0) {
      if (typeof entry.error === 'string') {
        this.logger.warn(`Recovery-backup retention skipped directory name=${ this.safeLogValue(name) }: ${ this.safeLogValue(entry.error) }`);
      }
      return undefined;
    }

    return { name, path, realPath, directory, symlink, verifiedBackup, createdAtMs: Number(createdAtMs), bytes: Number(bytes) };
  }

  private plan(
    entries: RecoveryBackupEntry[],
    totalBytes: number,
    input: AgentContainerRecoveryBackupRetentionRun,
  ): RecoveryBackupEntry[] {
    const planned = new Map<string, RecoveryBackupEntry>();
    for (const entry of entries) {
      if (entry.createdAtMs <= input.nowMs && input.nowMs - entry.createdAtMs > this.options.maxAgeMs && !this.createdDuringPass(entry, input)) {
        planned.set(entry.name, entry);
      }
    }

    let remainingBytes = totalBytes - [...planned.values()].reduce((total, entry) => total + entry.bytes, 0);
    for (const entry of entries) {
      if (remainingBytes <= this.options.maxTotalBytes) break;
      if (planned.has(entry.name) || !this.canDeleteForCap(entry, input)) continue;
      planned.set(entry.name, entry);
      remainingBytes -= entry.bytes;
    }

    return [...planned.values()].sort((left, right) => left.createdAtMs - right.createdAtMs || left.name.localeCompare(right.name));
  }

  private canDeleteForCap(entry: RecoveryBackupEntry, input: AgentContainerRecoveryBackupRetentionRun): boolean {
    if (entry.createdAtMs > input.nowMs || this.createdDuringPass(entry, input)) return false;

    return input.lowDisk || input.nowMs - entry.createdAtMs >= this.options.protectedAgeMs;
  }

  private createdDuringPass(entry: RecoveryBackupEntry, input: AgentContainerRecoveryBackupRetentionRun): boolean {
    // The manifest stores whole seconds; protect the same start second too, to avoid rounding a new backup backwards.
    return entry.createdAtMs >= input.passStartedAtMs - 1_000;
  }

  private async discard(entry: RecoveryBackupEntry): Promise<boolean> {
    try {
      await this.backups.discard(entry.path);
      return true;
    } catch (error) {
      this.logger.warn(`Recovery-backup retention could not delete directory name=${ this.safeLogValue(entry.name) }: ${ this.safeLogValue(error) }`);
      return false;
    }
  }

  private logResult(result: AgentContainerRecoveryBackupRetentionResult, dryRun: boolean): void {
    this.logger.info(`Recovery-backup retention ${ dryRun ? 'dry-run ' : ''}removed=${ result.removedCount } reclaimedBytes=${ result.reclaimedBytes } kept=${ result.keptCount } wouldDelete=${ result.wouldDeleteCount } wouldReclaimBytes=${ result.wouldReclaimBytes } rejected=${ result.rejectedCount } failures=${ result.failures }`);
  }

  private safeLogValue(value: unknown): string {
    return String(value ?? 'unknown').replace(/[\r\n\t]/g, ' ').slice(0, 160);
  }

  private static readonly LIST_SCRIPT = String.raw`
import json, os, re, stat, sys
request = json.loads(sys.stdin.read() or "{}")
volume, root = str(request.get("dataVolume") or ""), str(request.get("backupRoot") or "")
def reply(value):
    print(json.dumps(value))
    sys.exit(0)
def is_direct_backup(name):
    return bool(name) and "/" not in name and not name.startswith(".") and re.fullmatch(r".+-[a-f0-9]{12}-[0-9]{1,12}", name) is not None
def manifest_created_at(directory, name):
    if not is_direct_backup(name):
        return None
    manifest_path = os.path.join(directory, "manifest.json")
    try:
        manifest_info = os.lstat(manifest_path)
        if not stat.S_ISREG(manifest_info.st_mode):
            return None
        with open(manifest_path, "r", encoding="utf-8") as handle:
            manifest = json.load(handle)
        if not isinstance(manifest, dict) or not isinstance(manifest.get("containerId"), str) or not re.fullmatch(r"[a-f0-9]{12,64}", manifest["containerId"]):
            return None
        created_at = manifest.get("createdAt")
        repositories = manifest.get("repositories")
        if not isinstance(created_at, int) or created_at <= 0 or not isinstance(repositories, list) or not repositories:
            return None
        for index, repository in enumerate(repositories, 1):
            if not isinstance(repository, dict):
                return None
            names = {"bundle": "repo-" + str(index).zfill(2) + ".bundle", "trackedPatch": "repo-" + str(index).zfill(2) + "-tracked.patch", "dirtyFiles": "repo-" + str(index).zfill(2) + "-dirty.tar.gz"}
            digests = {"bundle": "bundleSha256", "trackedPatch": "trackedPatchSha256", "dirtyFiles": "dirtyFilesSha256"}
            for key, filename in names.items():
                if repository.get(key) != filename or not re.fullmatch(r"[a-f0-9]{64}", str(repository.get(digests[key]) or "")):
                    return None
                info = os.lstat(os.path.join(directory, filename))
                if not stat.S_ISREG(info.st_mode):
                    return None
        return created_at * 1000
    except (OSError, ValueError, TypeError):
        return None
def tree_size(directory):
    total = 0
    pending = [directory]
    while pending:
        current = pending.pop()
        with os.scandir(current) as children:
            for child in children:
                info = os.lstat(child.path)
                if stat.S_ISLNK(info.st_mode):
                    continue
                if stat.S_ISDIR(info.st_mode):
                    pending.append(child.path)
                elif stat.S_ISREG(info.st_mode):
                    total += max(0, int(info.st_size))
    return total
try:
    volume_info = os.lstat(volume)
    if not volume.startswith("/") or os.path.normpath(volume) != volume or not stat.S_ISDIR(volume_info.st_mode) or os.path.realpath(volume) != volume:
        reply({"status": "error", "error": "recovery backup data volume is unsafe"})
    if not root.startswith(volume.rstrip("/") + "/") or os.path.normpath(root) != root:
        reply({"status": "error", "error": "recovery backup root is outside the data volume"})
    try:
        root_info = os.lstat(root)
    except FileNotFoundError:
        reply({"status": "ok", "entries": [], "failures": []})
    if not stat.S_ISDIR(root_info.st_mode) or os.path.realpath(root) != root:
        reply({"status": "error", "error": "recovery backup root is not a real directory"})
    entries, failures = [], []
    for name in os.listdir(root):
        path = os.path.join(root, name)
        try:
            info = os.lstat(path)
            symlink = stat.S_ISLNK(info.st_mode)
            directory = stat.S_ISDIR(info.st_mode)
            real_path = "" if symlink or not directory else os.path.realpath(path)
            verified = directory and not symlink and real_path != root and os.path.commonpath([root, real_path]) == root and manifest_created_at(path, name) is not None
            created_at = manifest_created_at(path, name) if verified else 0
            size = tree_size(path) if verified else 0
            entries.append({"name": name, "path": path, "realPath": real_path, "directory": directory, "symlink": symlink, "verifiedBackup": bool(verified), "createdAtMs": created_at or 0, "bytes": size})
        except Exception as error:
            failures.append({"name": name, "error": str(error)[:160]})
    reply({"status": "ok", "entries": entries, "failures": failures})
except Exception as error:
    reply({"status": "error", "error": str(error)[:200]})
`;
}
