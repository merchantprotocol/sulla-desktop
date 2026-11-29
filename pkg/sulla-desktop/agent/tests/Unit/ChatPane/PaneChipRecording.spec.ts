// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatPaneTestDesk } from './ChatPaneTestDesk';
import { InMemoryChatArtifactStore } from './InMemoryChatArtifactStore';
import { ChatArtifactService } from '../../../services/ChatArtifactService';
import { ChatPaneReferenceRecorder, RecordingChatPaneShowPort } from '../../../services/ChatPaneReferenceRecorder';
import { ChatPaneShowService } from '../../../services/ChatPaneShowService';
import { ShowInPaneWorker } from '../../../tools/chat/show_in_pane';
import { TabHostChatPaneReferenceNotifier } from '@pkg/main/chatPaneChips/TabHostChatPaneReferenceNotifier';
import { CHAT_PANE_REFERENCE_CHANNEL, type ChatPaneReferenceRecord } from '@pkg/shared/chatPaneReference';

import type { ChatPaneReferenceAppendResult, ChatPaneReferenceStore } from '../../../database/models/ChatPaneReferenceRepository';

vi.mock('electron', () => ({ webContents: { getAllWebContents: () => [] } }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));

/** Saved-conversation sink: what a chat that isn't open receives. */
class MemoryChipStore implements ChatPaneReferenceStore {
  readonly appended: ChatPaneReferenceRecord[] = [];
  async appendToChat(record: ChatPaneReferenceRecord): Promise<ChatPaneReferenceAppendResult> {
    if (this.appended.some(existing => existing.id === record.id)) return 'exists';
    this.appended.push(record);
    return 'appended';
  }
}

/** The production wiring: real router, real chip recorder/notifier, real show_in_pane tool. */
class Harness {
  readonly desk = new ChatPaneTestDesk();
  readonly store = new MemoryChipStore();
  readonly logs: string[] = [];
  readonly artifacts = new ChatArtifactService(new InMemoryChatArtifactStore() as any, null, null, { present: vi.fn() as any });
  readonly port = new RecordingChatPaneShowPort(
    this.desk.router,
    new ChatPaneReferenceRecorder(this.store, new TabHostChatPaneReferenceNotifier(this.desk.tabManager), { log: message => this.logs.push(message) }, undefined, () => this.desk.clock),
    { log: message => this.logs.push(message) },
  );

  readonly worker = new ShowInPaneWorker(new ChatPaneShowService(async() => this.port, async() => this.artifacts));

  async call(threadId: string, input: Record<string, unknown>) {
    const worker = this.worker as any;
    worker.state = { metadata: { threadId } };
    const response = await worker._validatedCall(input);
    return JSON.parse(response.responseString);
  }

  chipsSentTo(tab: { sent: { channel: string; payload: unknown }[] }): ChatPaneReferenceRecord[] {
    return tab.sent.filter(entry => entry.channel === CHAT_PANE_REFERENCE_CHANNEL).map(entry => entry.payload as unknown as ChatPaneReferenceRecord);
  }

  allChips(): ChatPaneReferenceRecord[] {
    return [...this.desk.tabs.flatMap(tab => this.chipsSentTo(tab)), ...this.store.appended];
  }
}

describe('"Showing in pane" chips are recorded for every successful show', () => {
  let h: Harness;
  beforeEach(() => { h = new Harness() });

  it('records a shown chip for the open chat, delivered only to the tab that shows it', async() => {
    // risk: data accuracy — the chip must name exactly the item the pane showed, in the chat that showed it.
    const root = h.desk.openChat('tab-root', 'thread-root');
    const other = h.desk.openChat('tab-other', 'thread-other');

    const body = await h.call('thread-root', { url: 'https://example.com/report?token=abc', title: 'Weekly report' });

    expect(body.status).toBe('shown');
    const chips = h.chipsSentTo(root);
    expect(chips).toHaveLength(1);
    expect(chips[0]).toMatchObject({
      kind: 'pane_reference', status: 'shown', threadId: 'thread-root', label: 'Weekly report',
      item: { kind: 'url', url: 'https://example.com/report?token=abc', title: 'Weekly report' },
    });
    expect(chips[0].id).toBe(`pane-ref:thread-root:${ chips[0].toolCallId }`);
    expect(h.chipsSentTo(other)).toEqual([]);
    expect(h.store.appended).toEqual([]);
    // Query strings can carry tokens: never in a log line.
    expect(h.logs.join('\n')).not.toContain('token=abc');
    expect(h.desk.logs.join('\n')).not.toContain('token=abc');
  });

  it('records recorded_not_visible chips in the saved root conversation, sending nothing to any tab', async() => {
    // risk: persistence — a chip for a chat that isn't open must still be kept for when it is reopened.
    h.desk.openChat('tab-other', 'thread-other');
    h.desk.delegate('thread-worker', 'thread-root');

    const body = await h.call('thread-worker', { url: 'https://example.com/page' });

    expect(body.status).toBe('recorded_not_visible');
    expect(h.store.appended).toHaveLength(1);
    expect(h.store.appended[0]).toMatchObject({ status: 'recorded_not_visible', threadId: 'thread-root', item: { kind: 'url', url: 'https://example.com/page' } });
    expect(h.desk.tabs.flatMap(tab => tab.sent)).toEqual([]);
    h.desk.expectNothingActivated(expect);
  });

  it('puts a hidden sub-agent\'s chip in the root chat, never in the sub-agent thread', async() => {
    // risk: isolation — chips follow the router's trusted root resolution, not the caller's thread.
    const root = h.desk.openChat('tab-root', 'thread-root');
    h.desk.delegate('thread-child', 'thread-mid');
    h.desk.delegate('thread-mid', 'thread-root');

    await h.call('thread-child', { url: 'https://example.com/child' });

    expect(h.allChips().map(chip => chip.threadId)).toEqual(['thread-root']);
    expect(h.chipsSentTo(root)).toHaveLength(1);
  });

  it.each([
    ['an unsafe url', { url: 'file:///etc/passwd' }],
    ['a url with a password', { url: 'https://user:pass@example.com/' }],
    ['both url and artifact', { url: 'https://example.com', artifactId: 'x' }],
    ['an artifact of another chat', { artifactId: 'artifact-elsewhere' }],
  ])('records nothing for %s (rejected)', async(_label, input) => {
    // risk: data accuracy — a refused show must never leave a "Showing in pane" chip.
    h.desk.openChat('tab-root', 'thread-root');
    const body = await h.call('thread-root', input);
    expect(body.status).toBe('rejected');
    expect(h.allChips()).toEqual([]);
  });

  it('records the authorized artifact identity, not the name the agent typed', async() => {
    // risk: data accuracy — a chip click must reopen the real artifact id even when the agent passed its name.
    const root = h.desk.openChat('tab-root', 'thread-root');
    const store = (h.artifacts as any).store as InMemoryChatArtifactStore;
    const plan = await store.create({ threadId: 'thread-root', name: 'Plan', kind: 'markdown', content: '# plan', status: 'working' });

    await h.call('thread-root', { artifactId: 'Plan' });

    expect(h.chipsSentTo(root).map(chip => chip.item)).toEqual([{ kind: 'artifact', artifactId: plan.id, title: 'Plan' }]);
  });

  it('records one chip per tool call and none for an immediate coalesced repeat', async() => {
    // risk: idempotency — a retried show of the same item must not stack duplicate chips.
    const root = h.desk.openChat('tab-root', 'thread-root');

    await h.call('thread-root', { url: 'https://example.com/a' });
    await h.call('thread-root', { url: 'https://example.com/a' });
    expect(h.chipsSentTo(root)).toHaveLength(1);

    h.desk.clock += 10_000;
    await h.call('thread-root', { url: 'https://example.com/a' });
    const chips = h.chipsSentTo(root);
    expect(chips).toHaveLength(2);
    expect(new Set(chips.map(chip => chip.id)).size).toBe(2);
  });

  it('records a files/open pane item with its Files identity and name', async() => {
    // risk: data accuracy — files/open placement "pane" chips carry the Files id used to reopen it.
    const root = h.desk.openChat('tab-root', 'thread-root');
    await h.port.show({ callerThreadId: 'thread-root', scope: 'ancestry', toolCallId: 'call-file-1', item: { kind: 'file', fileId: 'file-9', path: 'Projects/p/report.html', name: 'report.html' } });
    expect(h.chipsSentTo(root)).toEqual([expect.objectContaining({
      id: 'pane-ref:thread-root:call-file-1', toolCallId: 'call-file-1', label: 'report.html',
      item: { kind: 'file', fileId: 'file-9', path: 'Projects/p/report.html', name: 'report.html' },
    })]);
  });

  it('never changes the tool result when the chip cannot be saved', async() => {
    // risk: reliability — a database outage must not turn a successful show into a failure.
    h.store.appendToChat = async() => { throw new Error('database unavailable') };
    const body = await h.call('thread-root', { url: 'https://example.com/x' });
    expect(body.status).toBe('recorded_not_visible');
  });
});
