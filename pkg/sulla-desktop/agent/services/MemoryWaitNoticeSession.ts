// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { MemoryWaitReason } from '@pkg/shared/agentReadinessStatus';
import type { BaseThreadState } from '../nodes/Graph';
import { MemoryAdmissionNoticePublisher } from './MemoryAdmissionNoticePublisher';

interface ActiveMemoryWaitNotice {
  token: string;
  reason?: MemoryWaitReason;
}

/** Owns the transient notice lifecycle for one physical start admission. */
export class MemoryWaitNoticeSession {
  private activeNotice: ActiveMemoryWaitNotice | undefined;

  constructor(
    private readonly publisher: MemoryAdmissionNoticePublisher,
    private readonly state: BaseThreadState | undefined,
  ) {}

  setWaiting(waiting: boolean, reason?: MemoryWaitReason): void {
    const current = this.activeNotice;
    if (!waiting) {
      if (!current) return;
      this.activeNotice = undefined;
      this.publisher.update(this.state, false, current.token);
      return;
    }

    if (current) {
      if (current.reason === reason) return;
      this.activeNotice = { token: current.token, ...(reason ? { reason } : {}) };
      this.publisher.update(this.state, true, current.token, reason);
      return;
    }

    const token = globalThis.crypto.randomUUID();
    this.activeNotice = { token, ...(reason ? { reason } : {}) };
    this.publisher.update(this.state, true, token, reason);
  }

  clear(): void {
    this.setWaiting(false);
  }
}
