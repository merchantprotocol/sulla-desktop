// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatPaneTestDesk } from './ChatPaneTestDesk';
import { InMemoryChatArtifactStore } from './InMemoryChatArtifactStore';
import { ChatArtifactPaneRouterPresenter } from '../../../services/ChatArtifactPanePresenter';
import { ChatArtifactService } from '../../../services/ChatArtifactService';
import { ChatPaneReferenceRecorder, RecordingChatPaneShowPort } from '../../../services/ChatPaneReferenceRecorder';
import { ChatPaneShowService } from '../../../services/ChatPaneShowService';
import { ShowInPaneWorker } from '../../../tools/chat/show_in_pane';
import { TabHostChatPaneReferenceNotifier } from '@pkg/main/chatPaneChips/TabHostChatPaneReferenceNotifier';
import { CHAT_PANE_REFERENCE_CHANNEL, ChatPaneReferenceFactory, type ChatPaneReferenceRecord } from '@pkg/shared/chatPaneReference';

import type { ChatPaneReferenceAppendResult, ChatPaneReferenceStore } from '../../../database/models/ChatPaneReferenceRepository';

vi.mock('electron', () => ({ webContents: { getAllWebContents: () => [] } }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));

/** Saved-conversation sink: what a chat that isn't open receives. */
class MemoryChipStore implements ChatPaneReferenceStore {
  readonly appended: ChatPaneReferenceRecord[] = [];
  /** Backend threads with no saved conversation row yet. */
  readonly unsaved = new Set<string>();
  async appendToChat(record: ChatPaneReferenceRecord): Promise<ChatPaneReferenceAppendResult> {
    if (this.unsaved.has(record.threadId)) return 'no-conversation';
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
    new ChatPaneReferenceRecorder(this.store, new TabHostChatPaneReferenceNotifier(this.desk.tabSource), { log: message => this.logs.push(message) }, undefined, () => this.desk.clock),
    { log: message => this.logs.push(message) },
  );

  readonly worker = new ShowInPaneWorker(new ChatPaneShowService(async() => this.port, async() => this.artifacts));

  /** One tool call; `toolCallId` is what ToolExecutor sets from the model's call id. */
  async call(threadId: string, input: Record<string, unknown>, toolCallId?: string) {
    const worker = this.worker as any;
    worker.state = { metadata: { threadId } };
    worker.toolCallId = toolCallId;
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
      item: { kind: 'url', url: 'https://example.com/report', title: 'Weekly report' },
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

  it('records one chip per tool call and none for a coalesced concurrent repeat', async() => {
    // risk: idempotency — a retried show of the same item racing the first must not stack duplicate chips.
    const root = h.desk.openChat('tab-root', 'thread-root');

    await Promise.all([h.call('thread-root', { url: 'https://example.com/a' }), h.call('thread-root', { url: 'https://example.com/a' })]);
    expect(h.chipsSentTo(root)).toHaveLength(1);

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

  it('says not_recorded, never recorded_not_visible, when the chip could not be saved', async() => {
    // risk: data accuracy — a database outage must not be reported to the agent as a recorded show.
    h.store.appendToChat = async() => { throw new Error('database unavailable') };
    const body = await h.call('thread-root', { url: 'https://example.com/x' });
    expect(body).toMatchObject({ shown: false, status: 'not_recorded', reason: 'persist-failed' });
    expect(body.message).toContain('failed');
  });

  it('says not_recorded with reason no-conversation when the chat has no saved row, and creates nothing', async() => {
    // risk: data accuracy — a show into a chat that was never saved must not claim it was recorded.
    h.store.unsaved.add('thread-root');
    h.desk.delegate('thread-worker', 'thread-root');

    const body = await h.call('thread-worker', { url: 'https://example.com/page' }, 'call-1');

    expect(body).toMatchObject({ shown: false, status: 'not_recorded', reason: 'no-conversation' });
    expect(body.message).toContain('no saved conversation');
    expect(h.store.appended).toEqual([]);
    expect(h.desk.tabs.flatMap(tab => tab.sent)).toEqual([]);
  });
});

describe('chips are keyed by the executor\'s tool call id', () => {
  let h: Harness;
  beforeEach(() => { h = new Harness() });

  it('a retried tool call with the same id leaves exactly one chip; different calls leave one each', async() => {
    // risk: idempotency — a retry of one tool call must never stack a second chip in the transcript.
    h.desk.delegate('thread-worker', 'thread-root');

    const first = await h.call('thread-worker', { url: 'https://example.com/a' }, 'toolu_call-A');
    h.desk.clock += 60_000; // well past the router's coalescing window: a genuine sequential retry
    const retry = await h.call('thread-worker', { url: 'https://example.com/a' }, 'toolu_call-A');

    expect(first.status).toBe('recorded_not_visible');
    expect(retry.status).toBe('recorded_not_visible');
    expect(h.store.appended.map(chip => chip.id)).toEqual(['pane-ref:thread-root:toolu_call-A']);

    h.desk.clock += 60_000;
    await h.call('thread-worker', { url: 'https://example.com/a' }, 'toolu_call-B');
    expect(h.store.appended.map(chip => chip.toolCallId)).toEqual(['toolu_call-A', 'toolu_call-B']);
  });

  it('a live chip carries the same id on retry, so the open chat keeps one', async() => {
    // risk: idempotency — the renderer drops a chip whose message id it already has; ids must match across retries.
    const root = h.desk.openChat('tab-root', 'thread-root');

    await h.call('thread-root', { url: 'https://example.com/a' }, 'toolu_call-A');
    h.desk.clock += 60_000;
    await h.call('thread-root', { url: 'https://example.com/a' }, 'toolu_call-A');

    expect(new Set(h.chipsSentTo(root).map(chip => chip.id))).toEqual(new Set(['pane-ref:thread-root:toolu_call-A']));
  });

  it('an artifact shown by an artifact tool is keyed by that tool call', async() => {
    // risk: idempotency — artifact presentation used to fall back to a fresh router request id on every call.
    const root = h.desk.openChat('tab-root', 'thread-root');
    const presenter = new ChatArtifactPaneRouterPresenter(async() => h.port);
    const artifacts = new ChatArtifactService(new InMemoryChatArtifactStore() as any, null, null, presenter);

    await artifacts.create('thread-root', { name: 'Plan', content: '# plan', toolCallId: 'toolu_art-1' });
    await vi.waitFor(() => expect(h.chipsSentTo(root)).toHaveLength(1));
    expect(h.chipsSentTo(root)[0]).toMatchObject({ id: 'pane-ref:thread-root:toolu_art-1', toolCallId: 'toolu_art-1', item: { kind: 'artifact', title: 'Plan' } });
  });

  it('without an executor id each call still gets its own chip, and the fallback is logged', async() => {
    // risk: idempotency — the one-off fallback must stay distinct per call, never collapse unrelated shows.
    h.desk.delegate('thread-worker', 'thread-root');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await h.call('thread-worker', { url: 'https://example.com/a' });
      h.desk.clock += 60_000;
      await h.call('thread-worker', { url: 'https://example.com/a' });
      expect(new Set(h.store.appended.map(chip => chip.id)).size).toBe(2);
      expect(log.mock.calls.map(call => String(call[0])).filter(line => line.includes('no tool call id'))).toHaveLength(2);
    } finally {
      log.mockRestore();
    }
  });
});

describe('chips never keep a URL query, fragment or URL-like title', () => {
  let h: Harness;
  beforeEach(() => { h = new Harness() });
  const SECRET = 'SECRET-TOKEN-7731';
  const FRAGMENT = 'FRAG-SECRET-5522';
  const tokenUrl = `https://example.com/oauth/callback?token=${ SECRET }&state=x#access_token=${ FRAGMENT }`;

  it('stores only origin + path in the saved transcript, while the live pane still gets the full URL', async() => {
    // risk: secrets — the transcript is ordinary chat data; a token in a query/fragment must never be persisted.
    const root = h.desk.openChat('tab-root', 'thread-root');
    h.desk.delegate('thread-worker', 'thread-hidden-root');

    await h.call('thread-worker', { url: tokenUrl, title: `https://example.com/oauth/callback?token=${ SECRET }` }, 'call-hidden');
    await h.call('thread-root', { url: tokenUrl, title: `token=${ SECRET }` }, 'call-live');

    const persisted = JSON.stringify(h.store.appended);
    const live = JSON.stringify(h.chipsSentTo(root));
    for (const payload of [persisted, live]) {
      expect(payload).not.toContain(SECRET);
      expect(payload).not.toContain(FRAGMENT);
    }
    expect(h.store.appended).toHaveLength(1);
    expect(h.chipsSentTo(root)).toHaveLength(1);
    expect(h.store.appended[0]).toMatchObject({ label: 'example.com/oauth/callback', item: { kind: 'url', url: 'https://example.com/oauth/callback' } });
    expect(h.store.appended[0].item).not.toHaveProperty('title');
    expect(h.chipsSentTo(root)[0]).toMatchObject({ label: 'example.com/oauth/callback', item: { url: 'https://example.com/oauth/callback' } });
    // The pane itself shows the page the agent asked for, query included (that path is not persisted).
    const paneEvent = root.sent.find(entry => entry.channel !== CHAT_PANE_REFERENCE_CHANNEL)!.payload as any;
    expect(paneEvent.item.url).toContain(SECRET);
  });

  it('re-sanitises a stored or IPC chip that still carries a query', () => {
    // risk: secrets — an older or forged payload must not bring a token back into the transcript.
    const legacy = {
      id: 'pane-ref:thread-root:call-old', kind: 'pane_reference', createdAt: 1, threadId: 'thread-root', toolCallId: 'call-old',
      status: 'shown', label: `token=${ SECRET }`, item: { kind: 'url', url: `https://example.com/p?token=${ SECRET }`, title: `?token=${ SECRET }` },
    };
    const parsed = new ChatPaneReferenceFactory().parse(legacy);
    expect(parsed).toMatchObject({ label: 'example.com/p', item: { kind: 'url', url: 'https://example.com/p' } });
    expect(JSON.stringify(parsed)).not.toContain(SECRET);
  });

  it.each([
    ['a full URL', 'https://example.com/x'],
    ['a key=value pair', 'session=abc123'],
    ['an @ address', 'me@example.com'],
    ['a fragment', 'Report #access'],
    ['a query', 'Report?id=4'],
    ['a scheme-less URL', 'example.com/private/path'],
    ['a www host', 'www.example.com'],
  ])('ignores a title that is %s and labels the chip from host + path', (_label, title) => {
    // risk: secrets — the label is rendered and saved; URL-like titles are the easiest way to leak a token.
    const record = new ChatPaneReferenceFactory().create({ threadId: 't', toolCallId: 'c', status: 'shown', createdAt: 1, item: { kind: 'url', url: 'https://example.com/docs/page', title } });
    expect(record.label).toBe('example.com/docs/page');
    expect(record.item).toEqual({ kind: 'url', url: 'https://example.com/docs/page' });
  });

  it('keeps an ordinary title as the label', () => {
    // risk: data accuracy — the filter must not throw away normal page titles.
    const record = new ChatPaneReferenceFactory().create({ threadId: 't', toolCallId: 'c', status: 'shown', createdAt: 1, item: { kind: 'url', url: 'https://example.com/docs', title: 'Q3 board review: draft 2' } });
    expect(record.label).toBe('Q3 board review: draft 2');
  });
});

describe('artifact chips never keep a URL-like title', () => {
  let h: Harness;
  beforeEach(() => { h = new Harness() });
  const SECRET = 'SECRET-TOKEN-4410';
  const unsafeTitles = [
    ['a data: URI', `data:text/plain,${ SECRET }`],
    ['a javascript: URI', `javascript:fetch('/x?t=${ SECRET }')`],
    ['a query URL', `https://example.com/cb?token=${ SECRET }`],
  ] as const;

  it.each(unsafeTitles)('drops %s typed as the title and labels the chip with the artifact name', async(_label, title) => {
    // risk: secrets — show_in_pane accepts any title for an artifact; it becomes the saved, rendered chip label.
    const root = h.desk.openChat('tab-root', 'thread-root');
    const store = (h.artifacts as any).store as InMemoryChatArtifactStore;
    const plan = await store.create({ threadId: 'thread-root', name: 'Plan', kind: 'markdown', content: '# plan', status: 'working' });

    const body = await h.call('thread-root', { artifactId: plan.id, title }, 'call-art');

    expect(body.status).toBe('shown');
    const chips = h.chipsSentTo(root);
    expect(chips).toHaveLength(1);
    expect(chips[0]).toMatchObject({ label: 'Plan', item: { kind: 'artifact', artifactId: plan.id, title: 'Plan' } });
    expect(JSON.stringify(h.allChips())).not.toContain(SECRET);
  });

  it('falls back to the neutral label when the artifact name is URL-like too', async() => {
    // risk: secrets — the stored artifact name is agent input as well and must pass the same filter.
    const root = h.desk.openChat('tab-root', 'thread-root');
    const store = (h.artifacts as any).store as InMemoryChatArtifactStore;
    const art = await store.create({ threadId: 'thread-root', name: `session=${ SECRET }`, kind: 'markdown', content: 'x', status: 'working' });

    await h.call('thread-root', { artifactId: art.id, title: `data:text/plain,${ SECRET }` }, 'call-art');

    expect(h.chipsSentTo(root)[0]).toMatchObject({ label: 'Artifact', item: { kind: 'artifact', artifactId: art.id } });
    expect(h.chipsSentTo(root)[0].item).not.toHaveProperty('title');
    expect(JSON.stringify(h.allChips())).not.toContain(SECRET);
  });

  it.each(unsafeTitles)('the factory drops %s on an artifact item at record time and at parse', (_label, title) => {
    // risk: secrets — the factory is the single filter for live intake and load-time hydration.
    const factory = new ChatPaneReferenceFactory();
    const record = factory.create({ threadId: 't', toolCallId: 'c', status: 'shown', createdAt: 1, item: { kind: 'artifact', artifactId: 'a-1', title } });
    expect(record.item).toEqual({ kind: 'artifact', artifactId: 'a-1' });
    expect(record.label).toBe('Artifact');

    const parsed = factory.parse({ ...record, label: title, item: { kind: 'artifact', artifactId: 'a-1', title } });
    expect(parsed).toEqual(record);
    expect(JSON.stringify(parsed)).not.toContain(SECRET);
  });

  it('keeps an ordinary artifact title', () => {
    // risk: data accuracy — the filter must not strip normal artifact titles.
    const record = new ChatPaneReferenceFactory().create({ threadId: 't', toolCallId: 'c', status: 'shown', createdAt: 1, item: { kind: 'artifact', artifactId: 'a-1', title: 'Q3 plan: draft 2' } });
    expect(record).toMatchObject({ label: 'Q3 plan: draft 2', item: { title: 'Q3 plan: draft 2' } });
  });
});
