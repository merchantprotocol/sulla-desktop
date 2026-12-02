// SPDX-License-Identifier: GPL-2.0-or-later

import type { TeamsDraftChanges, TeamsDraftHead, TeamsDraftPair, TeamsDraftWrite, TeamsEditBridge, TeamsPublishReceipt } from '../../../shared/teamsEdit';

interface PendingEdit { input: TeamsDraftWrite; receipt?: TeamsDraftPair | null; failure?: { message: string; retryable: boolean } }

export class TeamsEditSession {
  private readonly edits = new Map<string, PendingEdit>();
  busy = false;
  started = false;
  approvalError = '';
  approval?: TeamsPublishReceipt;
  nothingChanged = false;

  constructor(private readonly bridge: TeamsEditBridge, private readonly key: () => string) {}

  get count() { return this.edits.size }
  get attempts() { return [...this.edits.values()] }
  get writtenCount() { return this.attempts.filter(edit => Boolean(edit.receipt)).length }
  get canRetry() { return this.started && !this.attempts.some(edit => edit.failure?.retryable === false) }

  changes(slug: string): TeamsDraftChanges | undefined { return this.edits.get(slug)?.input.changes }

  /** Changes are relative to the original view. Never rebase an unsaved edit on refresh. */
  stage(slug: string, head: TeamsDraftHead, patch: TeamsDraftChanges): boolean {
    if (this.busy || this.started || (!this.edits.has(slug) && this.count >= 100)) return false;
    const existing = this.edits.get(slug);
    const changes = { ...existing?.input.changes, ...patch };
    for (const field of Object.keys(changes) as (keyof TeamsDraftChanges)[]) {
      if (changes[field] === undefined) delete changes[field];
    }
    if (!Object.keys(changes).length) this.edits.delete(slug);
    else this.edits.set(slug, { input: { slug, head: existing?.input.head ?? { ...head },
      idempotencyKey: existing?.input.idempotencyKey ?? this.key(),
      changes: { ...changes, ...(changes.canCall && { canCall: [...changes.canCall] }),
        ...(changes.model && { model: { ...changes.model } }) },
    } });
    this.approval = undefined;
    this.nothingChanged = false;
    return true;
  }

  discard(): boolean {
    if (this.busy || this.started) return false;
    this.edits.clear();
    return true;
  }

  /** This only clears the local overlay. It cannot undo a Files draft or a Decide card. */
  clearLocalAttempt(): boolean {
    if (this.busy || !this.started) return false;
    this.edits.clear();
    this.started = false;
    this.approvalError = '';
    return true;
  }

  async requestPublish(): Promise<void> {
    if (this.busy || !this.count || (this.started && !this.canRetry)) return;
    this.busy = true;
    this.started = true;
    this.approvalError = '';
    try {
      for (const edit of this.edits.values()) {
        if (edit.receipt !== undefined) continue;
        edit.failure = undefined;
        try {
          const receipt = await this.bridge.write(edit.input);
          if (receipt.status === 'failed') {
            edit.failure = { message: receipt.message, retryable: receipt.retryable };
          } else edit.receipt = receipt.status === 'draft' ? { fileId: receipt.fileId, versionId: receipt.versionId } : null;
        } catch {
          edit.failure = { message: 'Could not confirm the draft write. Retry checks the same edit.', retryable: true };
        }
      }
      // Never ask for a silently incomplete approval. Confirmed writes are not repeated on Retry.
      if (this.attempts.some(edit => edit.failure)) return;
      const pairs = this.attempts.flatMap(edit => edit.receipt ? [edit.receipt] : []);
      if (pairs.length) {
        try {
          this.approval = await this.bridge.request(pairs);
        } catch {
          this.approvalError = 'Could not confirm the Decide request. Retry uses the same exact draft versions.';
          return;
        }
      } else this.nothingChanged = true;
      this.edits.clear();
      this.started = false;
    } finally {
      this.busy = false;
    }
  }
}
