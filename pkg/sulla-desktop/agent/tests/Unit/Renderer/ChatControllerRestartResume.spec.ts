// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { ChatController, type SendHandler } from '@pkg/pages/chat/controller/ChatController';
import type { ResumeSnapshotTurn } from '@pkg/shared/ChatTurnResume';

const flush = async() => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
};

function resumed(sendId: string, acceptSeq: number, overrides: Partial<ResumeSnapshotTurn> = {}): ResumeSnapshotTurn {
  return {
    sendId,
    threadId: 'restart-thread',
    message: `message ${ sendId }`,
    triggerType: 'user_message',
    metadata: {},
    acceptSeq,
    createdAt: '2026-12-23T20:00:00.000Z',
    resumeAttempts: 1,
    stale: false,
    status: 'requeued',
    ...overrides,
  };
}

describe('ChatController restart-resume entry points', () => {
  // Story: Jonathon's waiting chat is answered exactly once after restart even when its renderer mounts after startup recovery.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T1 / acceptance A9
  // Catches: the renderer failing to pull durable rows on mount or dispatching the pulled row twice.
  it('T1 pulls on mount and drains the recovered row once', async() => {
    const send = vi.fn<SendHandler>(async() => {});
    const controller = new ChatController({ threadId: 'restart-thread' as any, sendHandler: send });
    const request = vi.fn(async() => [resumed('t1-renderer', 1)]);

    controller.setResumeSnapshotRequester(request);
    await flush();

    expect(request).toHaveBeenCalledWith('restart-thread');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][2]).toMatchObject({ sendId: 't1-renderer' });
    controller.dispose();
  });

  // Story: Jonathon's message is answered once when both the restored renderer queue and backend recovery retry the same sendId.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T2 / acceptance A9
  // Catches: queue hydration plus resume_snapshot creating two renderer rows or two sends.
  it('T2 merges a restored queue row and recovery row by sendId before draining', async() => {
    const original = new ChatController({ threadId: 'restart-thread' as any });
    original.queueMessage('restored message', [], { sendId: 't2-renderer' });
    const saved = original.serialize();
    original.dispose();
    const send = vi.fn<SendHandler>(async() => {});
    const controller = new ChatController({ hydrateFrom: saved, sendHandler: send });

    controller.setResumeSnapshotRequester(async() => [resumed('t2-renderer', 2)]);
    await flush();

    expect(controller.queue.value.filter(row => row.sendId === 't2-renderer')).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][2]).toMatchObject({ sendId: 't2-renderer' });
    controller.dispose();
  });

  // Story: Jonathon can Stop a running resumed chat and it stays stopped after another restart snapshot.
  // Asked: 2026-12-23 · Source: A9 review finding MF3 / acceptance A9
  // Catches: Stop omitting a resumed sendId so the durable row runs again after restart.
  it('MF3 Stop cancels the running resumed sendId and a refresh does not dispatch it again', async() => {
    const send = vi.fn<SendHandler>(() => new Promise<void>(() => {}));
    const stopped = vi.fn();
    const controller = new ChatController({ threadId: 'restart-thread' as any, sendHandler: send });
    controller.setRunHandlers({ onStop: stopped });
    const request = vi.fn(async() => [resumed('mf3-stop', 1)]);
    controller.setResumeSnapshotRequester(request);
    await flush();

    controller.stop();
    controller.setResumeSnapshotRequester(request);
    await flush();

    expect(stopped).toHaveBeenCalledExactlyOnceWith(['mf3-stop']);
    expect(send).toHaveBeenCalledTimes(1);
    expect(controller.queue.value).toEqual([expect.objectContaining({ sendId: 'mf3-stop', cancelledByStop: true })]);
    controller.dispose();
  });

  // Story: Jonathon can Stop then Retry a resumed message and receives one answer without the cancelled id returning.
  // Asked: 2026-12-23 · Source: A9 review finding MF4 / acceptance A9
  // Catches: Retry reopening the cancelled durable id or a racing snapshot restoring it beside the fresh retry.
  it('MF4 retires the stopped resume id before Retry and ignores it in later snapshots', async() => {
    const send = vi.fn<SendHandler>(() => new Promise<void>(() => {}));
    const cancel = vi.fn(async() => true);
    const controller = new ChatController({ threadId: 'restart-thread' as any, sendHandler: send });
    controller.setRunHandlers({ onStop: vi.fn(), onCancelSends: cancel });
    const request = vi.fn(async() => [resumed('mf4-old', 1)]);
    controller.setResumeSnapshotRequester(request);
    await flush();
    controller.stop();
    const stoppedRow = controller.queue.value.find(row => row.sendId === 'mf4-old')!;

    await controller.injectQueuedMessage(stoppedRow.id);
    await flush();
    const retried = controller.queue.value[0];
    controller.setResumeSnapshotRequester(request);
    await flush();

    expect(cancel).toHaveBeenCalledExactlyOnceWith(['mf4-old']);
    expect(retried.sendId).not.toBe('mf4-old');
    expect(send.mock.calls.filter(call => call[2]?.sendId === retried.sendId)).toHaveLength(1);
    expect(controller.queue.value.some(row => row.sendId === 'mf4-old')).toBe(false);
    controller.dispose();
  });

  // Story: Jonathon isn't surprised by a stale command auto-running, and crash loops stop after three resume attempts.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T8 / acceptance A9
  // Catches: stale or attempt-exhausted rows dispatching behind the human's back.
  it('T8 holds stale and failed recovery rows instead of auto-running them', async() => {
    const send = vi.fn<SendHandler>(async() => {});
    const controller = new ChatController({ threadId: 'restart-thread' as any, sendHandler: send });
    controller.setResumeSnapshotRequester(async() => [
      resumed('t8-stale', 1, { stale: true }),
      resumed('t8-failed', 2, { status: 'failed', lastError: 'resume_attempt_limit', resumeAttempts: 3 }),
    ]);
    await flush();

    expect(send).not.toHaveBeenCalled();
    expect(controller.queue.value).toEqual(expect.arrayContaining([
      expect.objectContaining({ sendId: 't8-stale', requiresResumeConfirmation: true }),
      expect.objectContaining({ sendId: 't8-failed', resumeFailed: true, deliveryError: 'resume_attempt_limit' }),
    ]));
    controller.dispose();
  });

  // Story: Jonathon's Retry reuses the waiting send id, while a genuinely new message runs afterward.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T9 / acceptance A9
  // Catches: confirmation manufacturing a second id or a fresh composer send overtaking recovery.
  it('T9 confirms a stale recovered row with its sendId ahead of a newly typed message', async() => {
    const send = vi.fn<SendHandler>(() => new Promise<void>(() => {}));
    const controller = new ChatController({ threadId: 'restart-thread' as any, sendHandler: send });
    controller.setResumeSnapshotRequester(async() => [resumed('t9-waiting', 1, { stale: true })]);
    await flush();
    const waiting = controller.queue.value[0];
    controller.send('new message');
    controller.injectQueuedMessage(waiting.id);
    await flush();

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][2]).toMatchObject({ sendId: 't9-waiting' });
    expect(controller.queue.value.map(row => row.text)).toEqual(['message t9-waiting', 'new message']);
    controller.dispose();
  });

  // Story: Jonathon's recovered and restored messages keep durable acceptance order across clocks and restart.
  // Asked: 2026-12-23 · Source: A9-PREMORTEM.md T10 / acceptance A9
  // Catches: snapshot arrival order or renderer timestamps overriding accept_seq, or duplicate sendIds surviving merge.
  it('T10 merges reversed snapshot input in accept_seq order with one row per sendId', async() => {
    const controller = new ChatController({ threadId: 'restart-thread' as any });
    controller.queueMessage('restored duplicate', [], { sendId: 't10-b' });
    controller.transitionRun({ type: 'send', messageId: 'active-run' as any });
    controller.setResumeSnapshotRequester(async() => [
      resumed('t10-c', 3),
      resumed('t10-b', 2),
      resumed('t10-a', 1),
    ]);
    await flush();

    expect(controller.queue.value.map(row => row.sendId)).toEqual(['t10-a', 't10-b', 't10-c']);
    expect(controller.queue.value.filter(row => row.sendId === 't10-b')).toHaveLength(1);
    controller.dispose();
  });
});
