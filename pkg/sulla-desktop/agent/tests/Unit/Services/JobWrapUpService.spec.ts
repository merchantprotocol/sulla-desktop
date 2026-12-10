// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';
import { JobWrapUpService, type JobWrapUpMessageSender, type JobWrapUpTimer } from '../../../app/Services/JobWrapUpService';
import type { StopPrincipalValue } from '../../../app/ValueObjects/StopPrincipal';

class FakeTimer implements JobWrapUpTimer {
  private next = 0;
  readonly callbacks = new Map<ReturnType<typeof setTimeout>, () => void>();
  readonly cancelled: Array<ReturnType<typeof setTimeout>> = [];
  schedule(_delay: number, callback: () => void): ReturnType<typeof setTimeout> { const id = ++this.next as unknown as ReturnType<typeof setTimeout>; this.callbacks.set(id, callback); return id; }
  cancel(handle: ReturnType<typeof setTimeout>): void { this.cancelled.push(handle); this.callbacks.delete(handle); }
  elapse(): void { for (const [id, callback] of [...this.callbacks]) { this.callbacks.delete(id); callback(); } }
}

class FakeMessages implements JobWrapUpMessageSender {
  readonly sent: Array<{ jobId: string; taskIndex?: number; message: string }> = [];
  readonly ids = new Map<number, string>();
  async send(input: Parameters<JobWrapUpMessageSender['send']>[0]): Promise<void> {
    this.sent.push(input);
    const id = `wrapup-${ input.taskIndex }`;
    this.ids.set(input.taskIndex ?? -1, id);
    await input.onQueued?.({ id, taskIndex: input.taskIndex ?? -1, threadId: 'worker-thread' });
  }
}

class FakeStops {
  readonly stopped: Array<[string, number]> = [];
  async stopTask(jobId: string, taskIndex: number): Promise<'stopped'> { this.stopped.push([jobId, taskIndex]); return 'stopped'; }
}

const principal = { kind: 'human' } as StopPrincipalValue;

describe('JobWrapUpService', () => {
  it('targets only the requested task and cancels its grace stop when it returns', async() => {
    // risk: lifecycle — a sibling worker must not receive a stop request or hard stop.
    const timer = new FakeTimer(); const messages = new FakeMessages(); const stops = new FakeStops();
    const service = new JobWrapUpService(stops as any, messages, timer);
    const receipts = await service.request('job-1', [1], principal, 'reason', 1, 'return now');
    expect(messages.sent).toHaveLength(1); expect(messages.sent[0].taskIndex).toBe(1);
    expect(receipts).toEqual([{ taskIndex: 1, delivery: 'queued' }]);
    expect(timer.callbacks.size).toBe(0);
    service.messagesConsumed(['wrapup-1'], 'worker-thread');
    service.taskSettled('job-1', 1); timer.elapse();
    expect(stops.stopped).toEqual([]); expect(timer.cancelled).toHaveLength(1);
  });

  it('hard-stops the targeted task after grace while its sibling keeps running', async() => {
    // risk: lifecycle — grace expiry must stop exactly one task, not cascade to siblings.
    const timer = new FakeTimer(); const messages = new FakeMessages(); const stops = new FakeStops();
    const service = new JobWrapUpService(stops as any, messages, timer);
    const receipts = await service.request('job-1', [0], principal, 'reason', 1, 'return now');
    expect(receipts).toEqual([{ taskIndex: 0, delivery: 'queued' }]);
    timer.elapse();
    expect(stops.stopped).toEqual([]);
    service.messagesConsumed(['wrapup-0'], 'worker-thread');
    timer.elapse();
    expect(stops.stopped).toEqual([['job-1', 0]]);
  });

  it('does not start the grace timer for a similarly named receipt on another thread', async() => {
    // risk: a sibling task's provider acknowledgement must not start this worker's hard-stop timer.
    const timer = new FakeTimer(); const messages = new FakeMessages(); const stops = new FakeStops();
    const service = new JobWrapUpService(stops as any, messages, timer);
    await service.request('job-1', [0], principal, 'reason', 1, 'return now');

    service.messagesConsumed(['wrapup-0'], 'sibling-thread');
    timer.elapse();
    expect(stops.stopped).toEqual([]);
    expect(timer.callbacks.size).toBe(0);
  });
});
