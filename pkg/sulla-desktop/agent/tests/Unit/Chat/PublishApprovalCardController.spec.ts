// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import type { DecisionRecord } from '@pkg/shared/decisions';
import { PublishApprovalViewBuilder } from '@pkg/shared/publishApproval';
import { DecisionStorePublishSettler } from '@pkg/pages/chat/services/publishApproval/DecisionStorePublishSettler';
import { PublishApprovalCardController } from '@pkg/pages/chat/services/publishApproval/PublishApprovalCardController';

const NOW = 1_800_000_000_000;

function record(overrides: Partial<DecisionRecord> = {}, payload: Record<string, unknown> = {}): DecisionRecord {
  return {
    id: 'decision-publish-1', conversationId: 'thread-1', channel: 'sulla-desktop', title: "Activate skill 'chat-dashboard-components' v3.0?",
    kind: 'approval', status: 'pending', createdAt: NOW - 60_000, expiresAt: NOW + 60_000,
    payload: { filesPublishRequestId: 'request-1', fileId: 'file-1', versionId: 'version-3', path: 'Use Cases/skills/chat-dashboard-components/SKILL.md', ...payload } as Record<string, string>,
    ...overrides,
  };
}

/** Records every settle call; can be told to fail like a lost network or a refused DecisionService write. */
class RecordingStore {
  readonly calls: { recordId: string; action: string; note?: string }[] = [];
  failNext: Error | null = null;
  private release: (() => void) | null = null;
  hold = false;

  async resolve(target: DecisionRecord, action: string, _answers?: unknown, note?: string): Promise<void> {
    this.calls.push({ recordId: target.id, action, ...(note === undefined ? {} : { note }) });
    if (this.hold) await new Promise<void>(resolve => { this.release = resolve });
    if (this.failNext) { const error = this.failNext; this.failNext = null; throw error; }
  }

  finish(): void { this.release?.() }
}

function setup(rec = record()) {
  const store = new RecordingStore();
  const controller = new PublishApprovalCardController(new DecisionStorePublishSettler(store as never, () => rec), () => NOW);
  return { store, controller, view: PublishApprovalViewBuilder.fromRecord(rec) };
}

describe('PublishApprovalCardController', () => {
  it('publishes exactly once when Approve is clicked twice while the first request is in flight', async() => {
    // risk: irreversible side effects — a double click must never send two publish approvals.
    const { store, controller, view } = setup();
    store.hold = true;
    const first = controller.approve(view, true);
    const second = controller.approve(view, true);
    expect(controller.display(view)).toBe('publishing');
    store.finish();
    expect(await first).toBe(true);
    expect(await second).toBe(false);
    expect(await controller.approve(view, true)).toBe(false);
    expect(store.calls).toEqual([{ recordId: 'decision-publish-1', action: 'approved' }]);
  });

  it('keeps the card actionable and never shows Published when the settle call fails', async() => {
    // risk: data accuracy — network loss while approving must not look like a publish.
    const { store, controller, view } = setup();
    store.failNext = new Error('Your answer was not recorded. Please retry.');
    expect(await controller.approve(view, true)).toBe(false);
    expect(controller.display(view)).toBe('pending');
    expect(controller.state.error).toContain('Not published');
    expect(controller.canAct(view, true)).toBe(true);
    expect(await controller.approve(view, true)).toBe(true);
    expect(store.calls.map(call => call.action)).toEqual(['approved', 'approved']);
  });

  it('refuses to settle a superseded or expired request', async() => {
    // risk: irreversible side effects — only the newest, live draft can be published.
    const superseded = setup(record({}, { supersededBy: { decisionId: 'decision-publish-2', versionId: 'version-4', versionLabel: 'v3.1' } }));
    const expired = setup(record({ expiresAt: NOW - 1 }));
    for (const { store, controller, view } of [superseded, expired]) {
      controller.state.note = 'no';
      expect(await controller.approve(view, true)).toBe(false);
      expect(await controller.decline(view)).toBe(false);
      expect(store.calls).toEqual([]);
    }
    expect(superseded.controller.display(superseded.view)).toBe('superseded');
    expect(expired.controller.display(expired.view)).toBe('expired');
  });

  it('shows an approved record without a publish outcome as Publishing, with no actions and never Published', async() => {
    // risk: data accuracy — approved is not published until Files confirms; the card must not claim it early.
    // The human approved; Files has not reported an outcome yet.
    const { store, controller, view: approvedNotYetPublished } = setup(record({ status: 'approved', settledAt: NOW - 1_000 } as Partial<DecisionRecord>));
    expect(controller.display(approvedNotYetPublished)).toBe('publishing');
    expect(controller.settled(approvedNotYetPublished)).toBe(false);
    expect(controller.canAct(approvedNotYetPublished, true)).toBe(false);
    controller.state.note = 'too late';
    expect(await controller.approve(approvedNotYetPublished, true)).toBe(false);
    expect(await controller.decline(approvedNotYetPublished)).toBe(false);
    expect(store.calls).toEqual([]);
    const failed = PublishApprovalViewBuilder.fromRecord(record({ status: 'approved' }, { publishOutcome: { state: 'failed', error: 'Files refused the publish.' } }));
    expect(controller.display(failed)).toBe('failed');
    expect(failed.error).toBe('Files refused the publish.');
    expect(controller.settled(failed)).toBe(true);
    const published = PublishApprovalViewBuilder.fromRecord(record({ status: 'approved' }, { publishOutcome: { state: 'published' } }));
    expect(controller.display(published)).toBe('published');
    // The one decision funnel settles as resolved/approve; Files still has to confirm before it reads Published.
    const resolvedApprove = { status: 'resolved', outcome: { decision: 'approve' } } as unknown as Partial<DecisionRecord>;
    const resolvedNotYetPublished = PublishApprovalViewBuilder.fromRecord(record(resolvedApprove));
    expect(controller.display(resolvedNotYetPublished)).toBe('publishing');
    expect(controller.canAct(resolvedNotYetPublished, true)).toBe(false);
    const resolvedPublished = PublishApprovalViewBuilder.fromRecord(record(resolvedApprove, { publishOutcome: { state: 'published' } }));
    expect(controller.display(resolvedPublished)).toBe('published');
  });

  it('cannot approve a draft that failed to load but can still decline it', async() => {
    // risk: consent — no blind approval of a draft that was deleted or moved.
    const { store, controller, view } = setup();
    expect(await controller.approve(view, false)).toBe(false);
    expect(await controller.decline(view)).toBe(true);
    expect(store.calls).toEqual([{ recordId: 'decision-publish-1', action: 'denied' }]);
  });

  it('sends the trimmed decline note through the decision store, and no note when it is blank', async() => {
    // risk: data accuracy — the requesting agent receives exactly what the human wrote.
    const withNote = setup();
    withNote.controller.openDecline(withNote.view);
    withNote.controller.state.note = '  Keep the gauge until the Activity page stops using it.  ';
    expect(await withNote.controller.decline(withNote.view)).toBe(true);
    expect(withNote.store.calls).toEqual([{ recordId: 'decision-publish-1', action: 'denied', note: 'Keep the gauge until the Activity page stops using it.' }]);
    expect(await withNote.controller.approve(withNote.view, true)).toBe(false);

    const blank = setup();
    blank.controller.state.note = '   ';
    await blank.controller.decline(blank.view);
    expect(blank.store.calls).toEqual([{ recordId: 'decision-publish-1', action: 'denied' }]);
  });
});
