// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs/promises';

import type { ScheduledDispatchReadinessProbe } from '../../../packages/workflow-engine/src/ScheduledDispatchReadiness.js';

/** Proves the propagated guest FUSE mount is visible from the manager namespace. */
export class FilesGuestMountReadinessProbe implements ScheduledDispatchReadinessProbe {
  private static readonly MOUNT_PATH = '/mnt/sulla/files';
  private static readonly USABILITY_PROBE_TIMEOUT_MS = 1_000;
  private pendingUsabilityProbe?: Promise<boolean>;

  constructor(
    private readonly mountInfoPath = '/proc/self/mountinfo',
    private readonly mountPath = FilesGuestMountReadinessProbe.MOUNT_PATH,
  ) {}

  async isReady(): Promise<boolean> {
    try {
      const mountInfo = await fs.readFile(this.mountInfoPath, 'utf8');

      if (!mountInfo.split('\n').some(line => this.isSullaFilesMount(line))) return false;
      if (!await this.probeMountUsability()) return false;

      const confirmedMountInfo = await fs.readFile(this.mountInfoPath, 'utf8');
      return confirmedMountInfo.split('\n').some(line => this.isSullaFilesMount(line));
    } catch {
      return false;
    }
  }

  private async probeMountUsability(): Promise<boolean> {
    if (!this.pendingUsabilityProbe) {
      const probe = fs.stat(this.mountPath)
        .then(status => status.isDirectory())
        .catch(() => false);
      this.pendingUsabilityProbe = probe;
      void probe.then(() => {
        if (this.pendingUsabilityProbe === probe) this.pendingUsabilityProbe = undefined;
      });
    }

    const probe = this.pendingUsabilityProbe;
    if (!probe) return false;

    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), FilesGuestMountReadinessProbe.USABILITY_PROBE_TIMEOUT_MS);

      void probe.then(ready => {
        clearTimeout(timer);
        resolve(ready);
      });
    });
  }

  private isSullaFilesMount(line: string): boolean {
    const separator = line.indexOf(' - ');
    if (separator < 0) return false;

    const mountFields = line.slice(0, separator).trim().split(/\s+/);
    const filesystemFields = line.slice(separator + 3).trim().split(/\s+/);
    const filesystem = filesystemFields[0] ?? '';

    return mountFields[4] === this.mountPath &&
      (filesystem === 'fuse' || filesystem.startsWith('fuse.')) &&
      filesystemFields[1] === 'sulla-files';
  }
}
