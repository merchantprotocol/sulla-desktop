// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { RemoteJobInboxRepository, type RemoteJobInboxRecord } from '../../Repositories/RemoteJobInboxRepository';
import { RemoteJobPayloadCodec } from './RemoteJobPayloadCodec';
import { RemoteJobProtocol, type RemoteJobResultBody } from './RemoteJobProtocol';

export type RemoteJobInboxHandler = (record: RemoteJobInboxRecord) => Promise<void>;
/** Optional filter when two services share a message type (job.sync probe vs. job.sync answer). */
export type RemoteJobInboxRecordFilter = (record: RemoteJobInboxRecord) => boolean;
export type RemoteJobInboxDeadLetterHandler = (record: RemoteJobInboxRecord, error: string) => Promise<void>;

/** Independently drains durable inbox lanes; urgent stop receipts never queue behind normal work. */
export class RemoteJobInboxProcessor {
  private static readonly PARTIAL_RESULT_STALE_AFTER_MS = 24 * 60 * 60 * 1_000;
  private readonly handlers = new Map<string, Array<{ handler: RemoteJobInboxHandler; accepts?: RemoteJobInboxRecordFilter }>>();
  private readonly deadLetterHandlers = new Map<string, RemoteJobInboxDeadLetterHandler>();
  private started = false;
  private urgentDrain?: Promise<void>;
  private normalDrain?: Promise<void>;
  private urgentDirty = false;
  private normalDirty = false;
  private readonly launchingPeers = new Set<string>();
  private retryTimer?: ReturnType<typeof setTimeout>;
  private readonly baseRetryDelayMs = 1_000;
  private retryDelayMs = this.baseRetryDelayMs;

  constructor(
    private readonly inbox: Pick<RemoteJobInboxRepository, 'nextPerPeer' | 'findResultParts' | 'markProcessed' | 'markProcessedMany' | 'markFailedMany' | 'markDeadLetterProcessed'> = new RemoteJobInboxRepository(),
    private readonly codec: RemoteJobPayloadCodec = new RemoteJobPayloadCodec(),
    private readonly now: () => number = Date.now,
  ) {}

  /** Without a filter a handler owns the type alone; filtered handlers share it and each takes the records it accepts. */
  register(type: string, handler: RemoteJobInboxHandler, accepts?: RemoteJobInboxRecordFilter): () => void {
    const entry = { handler, accepts };
    const existing = accepts ? (this.handlers.get(type) ?? []).filter(item => item.accepts) : [];
    this.handlers.set(type, [...existing, entry]);
    this.wake();
    return () => {
      const remaining = (this.handlers.get(type) ?? []).filter(item => item !== entry);
      if (remaining.length) this.handlers.set(type, remaining);
      else this.handlers.delete(type);
    };
  }

  private handlerFor(row: RemoteJobInboxRecord): RemoteJobInboxHandler | undefined {
    return (this.handlers.get(row.type) ?? []).find(item => !item.accepts || item.accepts(row))?.handler;
  }

  registerDeadLetterHandler(type: string, handler: RemoteJobInboxDeadLetterHandler): () => void {
    this.deadLetterHandlers.set(type, handler);
    return () => { if (this.deadLetterHandlers.get(type) === handler) this.deadLetterHandlers.delete(type) };
  }

  start(): void { this.started = true; this.wake(); }
  stop(): void {
    this.started = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  /** Fire-and-forget by design: link handlers only persist inbox rows and never run launches. */
  wake(): void {
    if (!this.started) return;
    this.urgentDirty = true;
    this.normalDirty = true;
    this.ensureDrain(true);
    this.ensureDrain(false);
  }

  private ensureDrain(urgent: boolean): void {
    if (urgent) {
      if (this.urgentDrain) return;
      this.urgentDrain = this.drain(true).finally(() => {
        this.urgentDrain = undefined;
        if (this.started && this.urgentDirty) this.ensureDrain(true);
      });
      return;
    }
    if (this.normalDrain) return;
    this.normalDrain = this.drain(false).finally(() => {
      this.normalDrain = undefined;
      if (this.started && this.normalDirty) this.ensureDrain(false);
    });
  }

  private async drain(urgent: boolean): Promise<void> {
    const blockedPeers = new Set<string>();
    let hadFailure = false;
    while (this.started) {
      if (urgent) this.urgentDirty = false;
      else this.normalDirty = false;
      const excludedPeers = urgent ? [...blockedPeers] : [...blockedPeers, ...this.launchingPeers];
      const rows = await this.inbox.nextPerPeer(urgent, excludedPeers);
      if (!rows.length) {
        if (!hadFailure) this.retryDelayMs = this.baseRetryDelayMs;
        return;
      }
      let succeeded = false;
      for (const row of rows) {
        const handler = this.handlerFor(row);
        let relatedIds = [row.envelopeId];
        try {
          let record = row;
          if (row.type === 'job.result') {
            const partial = RemoteJobProtocol.parse('job.result', row.body);
            const part = partial?.part;
            if (partial && part) {
              if (!row.peerEpoch || !row.peerKeyFingerprint || row.peerPairedAt === null) throw new Error('Chunked result has no authenticated pairing binding.');
              const parts = await this.inbox.findResultParts(row.peerDeviceId, row.peerEpoch, row.peerKeyFingerprint, row.peerPairedAt, partial.remoteJobId, partial.taskIndex, partial.resultHash);
              relatedIds = parts.map(part => part.envelopeId);
              if (parts.length !== part.count) {
                if (this.isStalePartialResult(parts)) {
                  if (await this.finishDeadLetter(row, `Incomplete remote-job result payload for ${ partial.remoteJobId }#${ partial.taskIndex } expired after 24 hours.`, relatedIds)) succeeded = true;
                  else { hadFailure = true; blockedPeers.add(row.peerDeviceId) }
                } else {
                  // Persisted chunks arrive over separate link events. Leave the whole set
                  // pending and block only this peer until another drain sees more parts.
                  blockedPeers.add(row.peerDeviceId);
                }
                continue;
              }
              const body = this.codec.reassemble(parts.map(part => part.body as RemoteJobResultBody));
              if (!body) throw new Error(`Invalid remote-job result payload for ${ partial.remoteJobId }#${ partial.taskIndex }.`);
              record = { ...row, body };
            }
          }
          if (row.attempts >= 5) {
            if (await this.finishDeadLetter(row, row.error ?? 'Remote-job inbox handler failed after five attempts.', relatedIds)) succeeded = true;
            else { hadFailure = true; blockedPeers.add(row.peerDeviceId) }
            continue;
          }
          if (!handler) throw new Error(`No remote-job handler registered for ${ row.type }.`);
          if (row.type === 'job.spawn') {
            this.launchingPeers.add(row.peerDeviceId);
            void this.dispatchSpawn(handler, record, relatedIds).catch(() => this.launchingPeers.delete(row.peerDeviceId));
            succeeded = true;
            continue;
          }
          await handler(record);
          await this.inbox.markProcessedMany(relatedIds);
          succeeded = true;
        } catch (error) {
          hadFailure = true;
          const message = error instanceof Error ? error.message : String(error);
          try { await this.failRows(relatedIds, message) }
          catch (failure) {
            console.warn('[RemoteJobInboxProcessor] failed to record an inbox attempt; retry will be scheduled.');
            this.scheduleRetry();
          }
          blockedPeers.add(row.peerDeviceId);
        }
      }
      if (!succeeded) return;
      if (!hadFailure) this.retryDelayMs = this.baseRetryDelayMs;
    }
  }

  private isStalePartialResult(parts: readonly RemoteJobInboxRecord[]): boolean {
    if (!parts.length) return false;
    let oldestReceivedAt = Number.POSITIVE_INFINITY;
    for (const part of parts) oldestReceivedAt = Math.min(oldestReceivedAt, Date.parse(part.receivedAt));
    return Number.isFinite(oldestReceivedAt) && this.now() - oldestReceivedAt >= RemoteJobInboxProcessor.PARTIAL_RESULT_STALE_AFTER_MS;
  }

  private async dispatchSpawn(handler: RemoteJobInboxHandler, record: RemoteJobInboxRecord, envelopeIds: readonly string[]): Promise<void> {
    let processed = false;
    try {
      await handler(record);
      await this.inbox.markProcessedMany(envelopeIds);
      processed = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try { await this.failRows(envelopeIds, message) }
      catch {
        console.warn('[RemoteJobInboxProcessor] failed to record a spawn attempt; retry will be scheduled.');
        this.scheduleRetry();
      }
    } finally {
      this.launchingPeers.delete(record.peerDeviceId);
    }
    if (processed) this.wake();
  }

  private async failRows(envelopeIds: readonly string[], error: string): Promise<void> {
    const exhausted = await this.inbox.markFailedMany(envelopeIds, error);
    for (const row of exhausted) await this.finishDeadLetter(row, error);
    this.scheduleRetry();
  }

  private async finishDeadLetter(record: RemoteJobInboxRecord, error: string, envelopeIds: readonly string[] = [record.envelopeId]): Promise<boolean> {
    try {
      await this.deadLetterHandlers.get(record.type)?.(record, error);
      await this.inbox.markDeadLetterProcessed(envelopeIds, error);
      return true;
    } catch {
      console.warn(`[RemoteJobInboxProcessor] dead-letter handling failed for ${ record.type }; retry will be scheduled.`);
      this.scheduleRetry();
      return false;
    }
  }

  private scheduleRetry(): void {
    if (!this.started || this.retryTimer) return;
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, 60_000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.wake();
    }, delay);
    (this.retryTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
  }
}
