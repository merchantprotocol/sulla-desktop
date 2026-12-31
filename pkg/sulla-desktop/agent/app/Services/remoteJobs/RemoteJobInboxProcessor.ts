// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { RemoteJobInboxRepository, type RemoteJobInboxRecord } from './RemoteJobInboxRepository';
import { RemoteJobPayloadCodec } from './RemoteJobPayloadCodec';
import { RemoteJobProtocol, type RemoteJobResultBody } from './RemoteJobProtocol';

export type RemoteJobInboxHandler = (record: RemoteJobInboxRecord) => Promise<void>;

/** Independently drains durable inbox lanes; urgent stop receipts never queue behind normal work. */
export class RemoteJobInboxProcessor {
  private readonly handlers = new Map<string, RemoteJobInboxHandler>();
  private started = false;
  private urgentDrain?: Promise<void>;
  private normalDrain?: Promise<void>;
  private urgentDirty = false;
  private normalDirty = false;
  private readonly launchingPeers = new Set<string>();

  constructor(
    private readonly inbox: Pick<RemoteJobInboxRepository, 'nextPerPeer' | 'findResultParts' | 'markProcessed' | 'markProcessedMany' | 'markFailed' | 'markFailedMany'> = new RemoteJobInboxRepository(),
    private readonly codec: RemoteJobPayloadCodec = new RemoteJobPayloadCodec(),
  ) {}

  register(type: string, handler: RemoteJobInboxHandler): () => void {
    this.handlers.set(type, handler);
    this.wake();
    return () => { if (this.handlers.get(type) === handler) this.handlers.delete(type); };
  }

  start(): void { this.started = true; this.wake(); }
  stop(): void { this.started = false; this.urgentDirty = false; this.normalDirty = false; }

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
    const drain = (async() => {
      const urgent = this.urgentDrain;
      if (urgent) await urgent;
      while (this.urgentDrain) await this.urgentDrain;
      if (this.started) await this.drain(false);
    })();
    this.normalDrain = drain.finally(() => {
      this.normalDrain = undefined;
      if (this.started && this.normalDirty) this.ensureDrain(false);
    });
  }

  private async drain(urgent: boolean): Promise<void> {
    const blockedPeers = new Set<string>();
    while (this.started) {
      if (urgent) this.urgentDirty = false;
      else this.normalDirty = false;
      const excludedPeers = urgent ? [...blockedPeers] : [...blockedPeers, ...this.launchingPeers];
      const rows = await this.inbox.nextPerPeer(urgent, excludedPeers);
      if (!rows.length) return;
      let succeeded = false;
      for (const row of rows) {
        const handler = this.handlers.get(row.type);
        let relatedIds = [row.envelopeId];
        try {
          if (!handler) throw new Error(`No remote-job handler registered for ${ row.type }.`);
          let record = row;
          if (row.type === 'job.result' && RemoteJobProtocol.validate(row.type, row.body) && 'part' in row.body && row.body.part) {
            const partial = row.body as RemoteJobResultBody;
            const parts = await this.inbox.findResultParts(row.peerDeviceId, partial.remoteJobId, partial.taskIndex);
            relatedIds = parts.map(part => part.envelopeId);
            if (parts.length !== partial.part.count) { blockedPeers.add(row.peerDeviceId); continue; }
            const body = this.codec.reassemble(parts.map(part => part.body as RemoteJobResultBody));
            if (!body) throw new Error(`Incomplete remote-job result payload for ${ partial.remoteJobId }#${ partial.taskIndex }.`);
            record = { ...row, body };
          }
          if (row.type === 'job.spawn') {
            this.launchingPeers.add(row.peerDeviceId);
            void this.dispatchSpawn(handler, record, relatedIds).catch(() => {
              console.error('[RemoteJobInboxProcessor] detached spawn inbox persistence failed.');
            });
            succeeded = true;
            continue;
          }
          await handler(record);
          await this.inbox.markProcessedMany(relatedIds);
          succeeded = true;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await this.inbox.markFailedMany(relatedIds, message);
          blockedPeers.add(row.peerDeviceId);
        }
      }
      if (!succeeded) return;
    }
  }

  private async dispatchSpawn(handler: RemoteJobInboxHandler, record: RemoteJobInboxRecord, envelopeIds: readonly string[]): Promise<void> {
    let processed = false;
    try {
      await handler(record);
      await this.inbox.markProcessedMany(envelopeIds);
      processed = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.inbox.markFailedMany(envelopeIds, message);
    } finally {
      this.launchingPeers.delete(record.peerDeviceId);
    }
    if (processed) this.wake();
  }
}
