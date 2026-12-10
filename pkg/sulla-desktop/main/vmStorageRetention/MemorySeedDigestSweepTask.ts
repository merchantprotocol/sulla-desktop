// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { GuestDirectoryJanitor } from './GuestShellScripts';
import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import { VmRetentionReceipts, type VmRetentionReceipt, type VmRetentionTask, type VmRetentionTaskContext, type VmRetentionTaskSchedule } from './VmStorageRetentionTypes';

export const MEMORY_SEED_ROOT = '/mnt/data/sulla/runtime/memory-seed';
const SEED_DIR = /^memory-seed-([a-f0-9]{64})$/;
const HOUR_MS = 60 * 60 * 1_000;

/** Port for the digest of the memory seed this app build mounts into agent containers. */
export interface MemorySeedCurrentDigestSource {
  currentDigest(): Promise<string | undefined>;
}

/**
 * Computes the content digest exactly as seedContentAddressedDirectoryIntoGuest
 * does (sorted walk; relative path, mode, then file bytes or link target).
 * The sweep only deletes when this digest's directory exists in the VM, so a
 * drift between the two algorithms makes the sweep do nothing, never delete
 * the live seed.
 */
export class MemorySeedDirectoryDigest implements MemorySeedCurrentDigestSource {
  private cached?: { source: string; digest: string };

  constructor(private readonly sourceDir: () => string) {}

  async currentDigest(): Promise<string | undefined> {
    try {
      const source = fs.realpathSync(this.sourceDir());
      if (this.cached?.source === source) return this.cached.digest;
      const hash = crypto.createHash('sha256');
      this.visit(source, '', hash);
      const digest = hash.digest('hex');
      this.cached = { source, digest };
      return digest;
    } catch {
      return undefined;
    }
  }

  private visit(directory: string, relative: string, hash: crypto.Hash): void {
    for (const name of fs.readdirSync(directory).sort()) {
      const absolute = path.join(directory, name);
      const childRelative = path.posix.join(relative, name);
      const stat = fs.lstatSync(absolute);
      hash.update(`${ childRelative }\0${ stat.mode }\0`);
      if (stat.isDirectory()) this.visit(absolute, childRelative, hash);
      else if (stat.isSymbolicLink()) hash.update(`link\0${ fs.readlinkSync(absolute) }\0`);
      else if (stat.isFile()) hash.update(fs.readFileSync(absolute));
      else throw new Error(`Unsupported memory seed entry: ${ absolute }`);
    }
  }
}

/** Deletes stale memory-seed-<digest> dirs: never the current digest, the newest, or any mounted one. */
export class MemorySeedDigestSweepTask implements VmRetentionTask {
  readonly name = 'memory-seed-digests';
  readonly weight = 'light';

  constructor(
    private readonly janitor: GuestDirectoryJanitor,
    private readonly current: MemorySeedCurrentDigestSource,
    private readonly root = MEMORY_SEED_ROOT,
  ) {}

  schedule(settings: VmStorageMaintenanceSettings): VmRetentionTaskSchedule {
    return { enabled: settings.enabled, intervalMs: HOUR_MS };
  }

  async run(context: VmRetentionTaskContext): Promise<VmRetentionReceipt> {
    const entries = await this.janitor.list(this.root);
    if (!entries) return VmRetentionReceipts.skipped('memory-seed-root-absent');
    const seeds = entries.filter(entry => entry.type === 'd' && SEED_DIR.test(entry.name));
    const digest = await this.current.currentDigest();
    if (!digest) return VmRetentionReceipts.blocked('memory-seed-current-digest-unavailable');
    const currentName = `memory-seed-${ digest }`;
    if (!seeds.some(entry => entry.name === currentName)) {
      // Fail closed: without proof of which dir is live, delete nothing.
      return VmRetentionReceipts.blocked('memory-seed-current-digest-not-on-disk', 0, [`memory-seed-dirs:${ seeds.length }`]);
    }
    const newest = [...seeds].sort((a, b) => b.mtimeMs - a.mtimeMs)[0]?.name;
    const names = seeds.map(entry => entry.name).filter(name => name !== currentName && name !== newest);
    // The guard re-checks container mounts (any state) right before each delete.
    const outcomes = names.length ? await this.janitor.delete(this.root, names, context.dryRun) : [];
    const summary = GuestDirectoryJanitor.summarize(outcomes);
    return VmRetentionReceipts.completed(summary.bytes, [`memory-seed-dirs:${ seeds.length }`, ...GuestDirectoryJanitor.notes('memory-seed', outcomes)], context.dryRun);
  }
}
