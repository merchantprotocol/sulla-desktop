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
  private urgentRerun = false;
  private normalRerun = false;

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
  stop(): void { this.started = false; this.urgentRerun = false; this.normalRerun = false; }

  /** Fire-and-forget by design: link handlers only persist inbox rows and never run launches. */
  wake(): void {
    if (!this.started) return;
    if (this.urgentDrain) this.urgentRerun = true;
    else this.startUrgentDrain();
    if (this.normalDrain) this.normalRerun = true;
    else this.startNormalDrain();
  }

  private startUrgentDrain(): void {
    const drain = this.drain(true);
    this.urgentDrain = drain.finally(() => {
      this.urgentDrain = undefined;
      if (this.started && this.urgentRerun) {
        this.urgentRerun = false;
        this.startUrgentDrain();
      }
    });
  }

  private startNormalDrain(): void {
    const urgent = this.urgentDrain;
    const drain = (async() => {
      if (urgent) await urgent;
      while (this.urgentDrain) await this.urgentDrain;
      if (this.started) await this.drain(false);
    })();
    this.normalDrain = drain.finally(() => {
      this.normalDrain = undefined;
      if (this.started && this.normalRerun) {
        this.normalRerun = false;
        this.startNormalDrain();
      }
    });
  }

  private async drain(urgent: boolean): Promise<void> {
    const blockedPeers = new Set<string>();
    while (this.started) {
      const rows = await this.inbox.nextPerPeer(urgent, [...blockedPeers]);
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
}
