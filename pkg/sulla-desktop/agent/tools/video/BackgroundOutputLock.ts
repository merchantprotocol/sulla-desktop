// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import { MediaOutputService } from './MediaOutputService';

export class BackgroundOutputLockedError extends Error {
  constructor(output: string) {
    super(`Another background-removal call is already writing ${ output }; choose a different output path. If a previous call just timed out or was cancelled, retry in a few seconds.`);
    this.name = 'BackgroundOutputLockedError';
  }
}

/** Cross-process output lock; its on-disk lease expires if the owning call dies. */
export class BackgroundOutputLock {
  private readonly staleAfterMs = 120_000;
  private readonly heartbeatMs = 30_000;
  private readonly operationTimeoutMs = 5_000;

  constructor(private readonly files: MediaOutputService) {}

  async acquire(output: string): Promise<BackgroundOutputLockLease> {
    const path = `${ output }.sulla-bg-removal.lock`;
    const token = randomUUID();
    const acquired = await this.files.acquireLock(path, token, this.staleAfterMs, { timeoutMs: this.operationTimeoutMs });
    if (!acquired) throw new BackgroundOutputLockedError(output);
    return new BackgroundOutputLockLease(this.files, path, token, this.heartbeatMs, this.operationTimeoutMs);
  }
}

export class BackgroundOutputLockLease {
  private readonly lostController = new AbortController();
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private refreshing = false;
  private released = false;

  constructor(
    private readonly files: MediaOutputService,
    private readonly path: string,
    private readonly token: string,
    heartbeatMs: number,
    private readonly operationTimeoutMs: number,
  ) {
    this.heartbeat = setInterval(() => { void this.refresh(); }, heartbeatMs);
    this.heartbeat.unref();
  }

  get signal(): AbortSignal { return this.lostController.signal; }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    clearInterval(this.heartbeat);
    await this.files.releaseLock(this.path, this.token, { timeoutMs: this.operationTimeoutMs }).catch(() => undefined);
  }

  private async refresh(): Promise<void> {
    if (this.released || this.refreshing || this.lostController.signal.aborted) return;
    this.refreshing = true;
    try {
      const retained = await this.files.refreshLock(this.path, this.token, { timeoutMs: this.operationTimeoutMs });
      if (!retained) this.lostController.abort(new Error('Background-removal output lock was lost; processing stopped.'));
    } catch {
      // A slow or failed refresh is transient: the lease stays valid for 120 s, so the next 30 s beat retries.
    } finally {
      this.refreshing = false;
    }
  }
}
