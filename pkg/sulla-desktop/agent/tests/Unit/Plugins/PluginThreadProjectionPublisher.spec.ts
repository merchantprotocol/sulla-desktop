/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { describe, expect, it } from 'vitest';

import {
  PluginThreadProjectionPublisher,
  type PluginProjectionIpc,
  type PluginProjectionSource,
  type PluginProjectionTimer,
} from '@pkg/pages/chat/plugins/PluginThreadProjectionPublisher';
import type { PluginProjectionPayload } from '@pkg/shared/plugins/PluginHostIpc';

class FakeIpc implements PluginProjectionIpc {
  sent: PluginProjectionPayload[] = [];
  async invoke(_channel: 'plugins:projection', payload: PluginProjectionPayload) { this.sent.push(payload) }
}

/** Manual clock: callbacks fire only when advanced. */
class FakeTimer implements PluginProjectionTimer {
  private now = 0;
  private seq = 0;
  private tasks = new Map<number, { at: number; run: () => void }>();
  set(callback: () => void, ms: number) { const id = ++this.seq; this.tasks.set(id, { at: this.now + ms, run: callback }); return id }
  clear(handle: unknown) { this.tasks.delete(handle as number) }
  advance(ms: number) {
    this.now += ms;
    for (const [id, task] of [...this.tasks]) if (task.at <= this.now) { this.tasks.delete(id); task.run() }
  }
}

const proactive = (id: string, createdAt: number, items: any[]): any => ({ id, kind: 'proactive', role: 'assistant', createdAt, text: '', result: { items } });
const resultItem = (jobId: string, extra: any = {}): any => ({
  jobId, taskIndex: 0, label: `Build ${ jobId }`, status: 'completed', purpose: 'build', verdict: 'Done', tone: 'ok', outcome: `${ jobId } shipped`, endedAt: Date.UTC(2026, 11, 1, 12), ...extra,
});

function source(extra: Partial<PluginProjectionSource> = {}): PluginProjectionSource {
  return {
    threadId:      'thread-A',
    localThreadId: 'local-A',
    active:        true,
    messages:      [
      proactive('m1', 1_000, [resultItem('job-1', { threadId: 'agent-thread-secret', workspace: '/mnt/worktrees/secret' })]),
      { id: 'm2', kind: 'subagent_exchange', role: 'assistant', createdAt: 2_000, direction: 'to_agent', agentId: 'a', label: 'x', summary: '', detail: '', status: 'running', jobId: 'job-2', conversationId: 'conv-2' } as any,
      { id: 'm3', kind: 'sulla', role: 'assistant', createdAt: 3_000, text: 'ok', fileReferences: [{ id: 'f', name: 'a.md', size: '1 KB', kind: 'md', fileRef: { fileId: 'file-1', versionId: 'v', path: '/secret/a.md', mime: 'text/markdown', size: 1, agentRunId: 'run-9' } }] } as any,
    ],
    artifacts: [{ id: 'art-1', kind: 'html', name: 'Report', status: 'idle', createdAt: 1, updatedAt: Date.UTC(2026, 11, 1), filesPath: '/secret/report.html', threadId: 'thread-A' } as any],
    ...extra,
  };
}

describe('PluginThreadProjectionPublisher', () => {
  // risk: data accuracy + privacy — the active chat's projection carries the contract shapes and nothing else.
  it('publishes the active thread\'s results, artifacts and run ids with no paths or foreign thread ids', () => {
    const ipc = new FakeIpc();
    const timer = new FakeTimer();
    const publisher = new PluginThreadProjectionPublisher(ipc, timer);
    publisher.update(source());
    timer.advance(250);

    expect(ipc.sent).toEqual([{
      threadId:  'thread-A',
      artifacts: [{ id: 'art-1', title: 'Report', kind: 'html', updatedAt: '2026-12-01T00:00:00.000Z' }],
      results:   [{ id: 'job-1:0', title: 'Build job-1', summary: 'job-1 shipped', status: 'completed', at: '2026-12-01T12:00:00.000Z', messageId: 'm1' }],
      runIds:    ['local-A', 'thread-A', 'job-2', 'conv-2', 'run-9'],
    }]);
    const wire = JSON.stringify(ipc.sent);
    expect(wire).not.toContain('/secret');
    expect(wire).not.toContain('agent-thread-secret');
  });

  // risk: policy — a background tab or a chat with no backend thread never publishes.
  it('sends nothing for an inactive tab or a chat without a backend thread', () => {
    const ipc = new FakeIpc();
    const timer = new FakeTimer();
    const publisher = new PluginThreadProjectionPublisher(ipc, timer);
    publisher.update(source({ active: false }));
    publisher.update(source({ threadId: undefined }));
    timer.advance(1_000);
    expect(ipc.sent).toEqual([]);

    // Going inactive before the debounce fires cancels the pending push.
    publisher.update(source());
    publisher.update(source({ active: false }));
    timer.advance(1_000);
    expect(ipc.sent).toEqual([]);
  });

  // risk: business logic — bursts of transcript changes collapse into one push of the latest state.
  it('debounces rapid updates into one send of the latest state and skips unchanged re-sends', () => {
    const ipc = new FakeIpc();
    const timer = new FakeTimer();
    const publisher = new PluginThreadProjectionPublisher(ipc, timer);
    publisher.update(source({ artifacts: [] }));
    timer.advance(100);
    publisher.update(source({ artifacts: [] }));
    timer.advance(100);
    publisher.update(source());
    timer.advance(249);
    expect(ipc.sent).toHaveLength(0);
    timer.advance(1);
    expect(ipc.sent).toHaveLength(1);
    expect(ipc.sent[0].artifacts).toHaveLength(1);

    publisher.update(source());
    timer.advance(250);
    expect(ipc.sent).toHaveLength(1);

    // Becoming active again re-sends even an unchanged projection.
    publisher.update(source({ active: false }));
    publisher.update(source());
    timer.advance(250);
    expect(ipc.sent).toHaveLength(2);
  });
});
