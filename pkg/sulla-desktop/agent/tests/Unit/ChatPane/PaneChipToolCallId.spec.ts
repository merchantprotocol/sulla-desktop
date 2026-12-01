// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ webContents: { getAllWebContents: () => [] } }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));

import { ChatPaneTestDesk } from './ChatPaneTestDesk';
import { ToolExecutor } from '@pkg/agent/controllers/ToolExecutor';
import type { ChatPaneReferenceAppendResult, ChatPaneReferenceStore } from '@pkg/agent/database/models/ChatPaneReferenceRepository';
import { ChatPaneReferenceRecorder, RecordingChatPaneShowPort } from '@pkg/agent/services/ChatPaneReferenceRecorder';
import { ChatPaneShowService } from '@pkg/agent/services/ChatPaneShowService';
import { ShowInPaneWorker } from '@pkg/agent/tools/chat/show_in_pane';
import '@pkg/agent/tools/manifests';
import { toolDecisionPort } from '@pkg/agent/tools/toolDecisionPort';
import { toolRegistry } from '@pkg/agent/tools/registry';
import type { ChatPaneReferenceRecord } from '@pkg/shared/chatPaneReference';

class MemoryChipStore implements ChatPaneReferenceStore {
  readonly appended: ChatPaneReferenceRecord[] = [];
  async appendToChat(record: ChatPaneReferenceRecord): Promise<ChatPaneReferenceAppendResult> {
    if (this.appended.some(existing => existing.id === record.id)) return 'exists';
    this.appended.push(record);
    return 'appended';
  }
}

/** The real ToolExecutor running the real show_in_pane tool against the real router + chip recorder. */
class ExecutorHarness {
  readonly desk = new ChatPaneTestDesk();
  readonly store = new MemoryChipStore();
  readonly port = new RecordingChatPaneShowPort(this.desk.router, new ChatPaneReferenceRecorder(this.store, { notify: () => {} }, { log: () => {} }, undefined, () => this.desk.clock), { log: () => {} });
  readonly executor = new ToolExecutor({ nodeId: 'n', nodeName: 'n', currentNodeRunContext: null, wsChatMessage: async() => true, bumpStateVersion: () => {} });

  constructor(parallel = false) {
    if (parallel) (this.executor as any).ctx.parallelToolCalls = true;
    // Only the chat side channels are silenced; tool creation, invocation and id handling are production code.
    for (const method of ['emitToolCallEvent', 'emitToolResultEvent', 'persistToolCallForPayload', 'persistStructuredToolRunRecord', 'dispatchToWebSocket']) {
      Object.defineProperty(this.executor, method, { configurable: true, value: async() => undefined });
    }
    // Desktop main registers its approval port at startup; show_in_pane is a read tool that needs no approval there.
    vi.spyOn(toolDecisionPort, 'resolve').mockReturnValue({ requiresApproval: async() => false, request: async() => { throw new Error('no approval expected') } } as any);
    // The registered tool exactly as production creates it; only its pane service points at this desk.
    const create = toolRegistry.createTool.bind(toolRegistry);
    vi.spyOn(toolRegistry, 'createTool').mockImplementation(async(name: string) => {
      const tool = await create(name);
      expect(tool).toBeInstanceOf(ShowInPaneWorker);
      Object.defineProperty(tool, 'service', { value: new ChatPaneShowService(async() => this.port, async() => ({}) as any) });
      return tool;
    });
    this.desk.delegate('thread-worker', 'thread-root');
  }

  state() {
    return { messages: [], metadata: { threadId: 'thread-worker', wsChannel: 'fixture' } } as any;
  }
}

describe('ToolExecutor gives each tool its model tool call id', () => {
  afterEach(() => { vi.restoreAllMocks() });

  it('a replayed tool call (same id) leaves one chip; a new call id leaves another', async() => {
    // risk: idempotency — a retried model tool call must map to the same transcript record, not a duplicate chip.
    const h = new ExecutorHarness();
    const call = { name: 'show_in_pane', id: 'toolu_01ABC', args: { url: 'https://example.com/a' } };

    expect(await h.executor.executeToolCalls(h.state(), [call])).toEqual([expect.objectContaining({ success: true })]);
    h.desk.clock += 60_000;
    await h.executor.executeToolCalls(h.state(), [call]);
    expect(h.store.appended.map(chip => chip.toolCallId)).toEqual(['toolu_01ABC']);

    h.desk.clock += 60_000;
    await h.executor.executeToolCalls(h.state(), [{ ...call, id: 'toolu_02DEF' }]);
    expect(h.store.appended.map(chip => chip.id)).toEqual(['pane-ref:thread-root:toolu_01ABC', 'pane-ref:thread-root:toolu_02DEF']);
  });

  it('the parallel batch path passes each call its own id', async() => {
    // risk: idempotency — the parallel executor path must key chips by call id too.
    const h = new ExecutorHarness(true);
    await h.executor.executeToolCalls(h.state(), [
      { name: 'show_in_pane', id: 'toolu_P1', args: { url: 'https://example.com/one' } },
      { name: 'show_in_pane', id: 'toolu_P2', args: { url: 'https://example.com/two' } },
    ]);
    expect(h.store.appended.map(chip => chip.toolCallId).sort()).toEqual(['toolu_P1', 'toolu_P2']);
  });
});
