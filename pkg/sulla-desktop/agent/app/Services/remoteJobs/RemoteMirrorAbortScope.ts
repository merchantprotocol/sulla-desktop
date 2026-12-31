// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import type { RemoteMacLink, RemoteMacLinkSource } from './RemoteMacLink';
import { JobAbortScope } from '../JobAbortScope';
import type { AgentJobRemoteLinkStore } from '../../Repositories/AgentJobRemoteLinkRepository';
import { RemoteJobPayloadCodec } from './RemoteJobPayloadCodec';

/** Cancellation bridge for a runner-less mirror; persisted intent precedes urgent wire delivery. */
export class RemoteMirrorAbortScope extends JobAbortScope {
  private readonly stopRequests = new Map<number | undefined, { stopId: string; operation?: Promise<string> }>();
  private readonly suppressedStopTasks = new Set<number>();

  constructor(
    private readonly localJobId: string,
    private readonly localTaskIndex: number,
    private readonly links: Pick<AgentJobRemoteLinkStore, 'findByLocalTask' | 'recordStopSent'>,
    private readonly linkSource?: RemoteMacLinkSource,
    private readonly codec: RemoteJobPayloadCodec = new RemoteJobPayloadCodec(),
    private readonly now: () => number = Date.now,
    private readonly createId: () => string = randomUUID,
  ) { super(); }

  override abortTask(taskIndex: number): void {
    super.abortTask(taskIndex);
    if (this.suppressedStopTasks.delete(taskIndex)) return;
    void this.requestStop(taskIndex).catch(error => console.warn('[RemoteMirrorAbortScope] could not queue remote task stop:', (error as Error).message));
  }

  suppressNextStop(taskIndex = 0): void { this.suppressedStopTasks.add(taskIndex); }

  /** Replays a stop intent persisted before a process died, preserving its idempotency key. */
  async resendPendingStop(): Promise<boolean> {
    const linkRow = await this.links.findByLocalTask(this.localJobId, this.localTaskIndex);
    if (!linkRow?.stopId || !linkRow.stopSentAt || linkRow.stopReceipt) return false;
    const payload = this.codec.encode('job.stop', {
      v: 1,
      stopId: linkRow.stopId,
      requestId: linkRow.requestId,
      parentDeviceId: this.link().localDeviceId(),
      ...(linkRow.remoteJobId ? { remoteJobId: linkRow.remoteJobId } : {}),
      ...(linkRow.remoteTaskIndex !== null ? { taskIndex: linkRow.remoteTaskIndex } : {}),
      mode: 'now',
      reason: 'parent requested stop',
      sentAt: linkRow.stopSentAt,
    })[0];
    await this.link().send(linkRow.peerDeviceId, 'jobs', payload.type, payload.body, { id: linkRow.stopId, urgent: true });
    return true;
  }

  override abortJob(): void {
    super.abortJob();
    void this.requestStop(undefined).catch(error => console.warn('[RemoteMirrorAbortScope] could not queue remote job stop:', (error as Error).message));
  }

  async requestStop(taskIndex?: number, mode: 'now' | 'wrap_up' = 'now', reason = 'parent requested stop'): Promise<string> {
    const pending = this.stopRequests.get(taskIndex) ?? { stopId: this.createId() };
    this.stopRequests.set(taskIndex, pending);
    if (pending.operation) return pending.operation;
    const operation = this.persistAndSendStop(pending.stopId, taskIndex, mode, reason);
    pending.operation = operation;
    try { return await operation }
    catch (error) {
      pending.operation = undefined;
      throw error;
    }
  }

  private async persistAndSendStop(stopId: string, taskIndex: number | undefined, mode: 'now' | 'wrap_up', reason: string): Promise<string> {
    const sentAt = new Date(this.now()).toISOString();
    const linkRow = await this.links.findByLocalTask(this.localJobId, this.localTaskIndex);
    if (!linkRow) throw new Error(`Remote link for ${this.localJobId}#${this.localTaskIndex} was not found.`);
    await this.links.recordStopSent(this.localJobId, this.localTaskIndex, stopId, sentAt);
    const payload = this.codec.encode('job.stop', {
      v: 1,
      stopId,
      requestId: linkRow.requestId,
      parentDeviceId: this.link().localDeviceId(),
      ...(linkRow.remoteJobId ? { remoteJobId: linkRow.remoteJobId } : {}),
      ...(linkRow.remoteTaskIndex !== null ? { taskIndex: linkRow.remoteTaskIndex } : {}),
      mode,
      reason,
      sentAt,
    })[0];
    await this.link().send(linkRow.peerDeviceId, 'jobs', payload.type, payload.body, { id: stopId, urgent: true });
    return stopId;
  }

  private link(): RemoteMacLink {
    if (!this.linkSource) throw new Error('Mac Link is unavailable in this process; inject it from the desktop main process.');
    return typeof this.linkSource === 'function' ? this.linkSource() : this.linkSource;
  }
}
