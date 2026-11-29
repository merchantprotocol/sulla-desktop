// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';

interface DecisionSource {
  subscribe(listener: (record: DecisionRecord) => void): () => void;
  recordPublishOutcome?(id: string, status: 'published' | 'failed', error?: string): Promise<boolean>;
}

interface FilesPublishClient {
  request(path: string, options: { method: string; headers?: Record<string, string>; body?: string }): Promise<{ ok: boolean; status: number; json?: () => Promise<unknown> }>;
}

/** Applies a human's durable publish decision to Files exactly once per running Desktop session. */
export class FilesPublishDecisionApplier {
  private readonly handled = new Set<string>();
  private unsubscribe?: () => void;

  constructor(
    private readonly decisions: DecisionSource,
    private readonly client: () => Promise<FilesPublishClient>,
    private readonly reportFailure: (message: string, error?: unknown) => void,
  ) {}

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.decisions.subscribe(record => { void this.apply(record) });
  }

  private async apply(record: DecisionRecord): Promise<void> {
    const requestId = record.payload?.filesPublishRequestId;
    if (typeof requestId !== 'string' || !requestId || record.kind !== 'approval' || !['approved', 'denied', 'expired'].includes(record.status) ||
        (record.status === 'approved' && (record.answeredBy?.kind !== 'human' ||
          record.payload.publishApprovalStatus !== undefined && record.payload.publishApprovalStatus !== 'pending')) ||
        this.handled.has(record.id)) return;
    this.handled.add(record.id);
    const action = record.status === 'approved' ? 'approve' : 'reject';
    try {
      const client = await this.client();
      if (record.status === 'approved') {
        const locationError = await this.draftLocationError(client, record);
        if (locationError) {
          await client.request(`/v1/files/publish-requests/${ encodeURIComponent(requestId) }/reject`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
          }).catch(() => undefined);
          this.reportFailure(locationError);
          await this.saveOutcome(record.id, 'failed', locationError);
          return;
        }
      }
      const response = await client.request(`/v1/files/publish-requests/${ encodeURIComponent(requestId) }/${ action }`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      if (record.status !== 'approved') {
        if (!response.ok && response.status !== 409) this.reportFailure(`Files publish request ${ action } failed: HTTP ${ response.status }`);
        return;
      }
      if (!response.ok) {
        const message = response.status === 404
          ? 'The requested draft was deleted or moved before approval; nothing was published.'
          : `Files could not confirm publishing this draft (HTTP ${ response.status }); it was not marked published.`;
        this.reportFailure(message);
        await this.saveOutcome(record.id, 'failed', message);
        return;
      }
      await this.saveOutcome(record.id, 'published');
    } catch (error) {
      if (record.status === 'approved') {
        const message = 'Files was unreachable while publishing this draft; publication was not confirmed.';
        this.reportFailure(message);
        await this.saveOutcome(record.id, 'failed', message);
      } else {
        this.reportFailure(`Files publish request ${ action } failed:`, error);
      }
    }
  }

  private async draftLocationError(client: FilesPublishClient, record: DecisionRecord): Promise<string | null> {
    const fileId = record.payload?.fileId;
    const requestedPath = record.payload?.path;
    if (typeof fileId !== 'string' || !fileId || typeof requestedPath !== 'string' || !requestedPath) return null;
    const response = await client.request(`/v1/files/${ encodeURIComponent(fileId) }`, { method: 'GET', headers: { accept: 'application/json' } });
    if (!response.ok) {
      return response.status === 404
        ? 'The requested draft was deleted or moved before approval; nothing was published.'
        : `Files could not verify the draft location (HTTP ${ response.status }); nothing was published.`;
    }
    if (!response.json) return null;
    const details = await response.json();
    if (!details || typeof details !== 'object' || !('path' in details) || typeof details.path !== 'string') return null;
    if (this.normalizePath(details.path) !== this.normalizePath(requestedPath)) {
      return 'The requested draft was moved after this approval was created; nothing was published.';
    }
    return null;
  }

  private normalizePath(path: string): string {
    return path.replace(/^\/?mnt\/sulla-files\//, '').replace(/^\/+/, '');
  }

  private async saveOutcome(id: string, status: 'published' | 'failed', error?: string): Promise<void> {
    try {
      await this.decisions.recordPublishOutcome?.(id, status, error);
    } catch (failure) {
      this.reportFailure('The Files result could not be saved to its approval record; the card remains unconfirmed.', failure);
    }
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.handled.clear();
  }
}
