// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// The renderer's restore paths (localStorage cache, DB fallback over IPC) and
// the chip itself re-validate stored chips with the same class the live IPC
// intake uses, so a chip saved by an older build never shows or reopens a token.
import { mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shallowRef } from 'vue';

const controller = vi.hoisted(() => ({ thread: { value: { id: 'ui-root', backendThreadId: 'thread-root' } } }));
vi.mock('@pkg/pages/chat/controller/useChatController', () => ({ useChatController: () => controller }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { on: vi.fn(), once: vi.fn(), send: vi.fn(), invoke: vi.fn(async() => ({ success: true })), removeListener: vi.fn() } }));

import PaneReferenceChip from '@pkg/pages/chat/components/transcript/PaneReferenceChip.vue';
import { ChatPaneController } from '@pkg/pages/chat/services/pane/ChatPaneController';
import { CHAT_PANE_CONTROLLER_KEY, type ChatPaneHandle } from '@pkg/pages/chat/services/pane/ChatPaneInjection';
import { ChatPaneStateStore } from '@pkg/pages/chat/services/pane/ChatPaneStateStore';
import { LocalStoragePersister } from '@pkg/pages/chat/services/LocalStoragePersister';
import { ChatPaneReferenceFactory } from '@pkg/shared/chatPaneReference';
import { asThreadId } from '@pkg/pages/chat/types/chat';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import type { ChatPaneShowEvent } from '@pkg/shared/chatPane';

const SECRET = 'SECRET-TOKEN-5520';
const factory = new ChatPaneReferenceFactory();

function legacyChip(toolCallId: string, item: Record<string, unknown>) {
  return {
    id: `pane-ref:thread-root:${ toolCallId }`, kind: 'pane_reference', createdAt: 5, threadId: 'thread-root', toolCallId, status: 'shown',
    item, label: `https://example.com/share/doc?token=${ SECRET }`,
  };
}
const leakyUrlChip = legacyChip('call-legacy', { kind: 'url', url: `https://example.com/share/doc?token=${ SECRET }#k=${ SECRET }`, title: `javascript:fetch('/x?t=${ SECRET }')` });
const scriptChip = legacyChip('call-script', { kind: 'url', url: `javascript:alert('${ SECRET }')` });
const user = { id: 'm-user', kind: 'user', createdAt: 1, text: 'Show me the doc' };
const threadId = asThreadId('ui-root');
const legacyState = () => ({ thread: { id: threadId, title: 'Chat', backendThreadId: 'thread-root', updatedAt: 1, messages: [user, leakyUrlChip, scriptChip] } });

/** A cache entry exactly as an older build left it (indexed, so startup GC keeps it). */
function cacheLegacyThread(): void {
  localStorage.setItem('chat:index', JSON.stringify([threadId]));
  localStorage.setItem(`chat:thread:${ threadId }`, JSON.stringify(legacyState()));
}

class PaneHarness {
  readonly sent: ChatPaneShowEvent[] = [];
  readonly storage = new Map<string, string>();
  readonly controller = new ChatPaneController('thread-root', new ChatPaneStateStore({
    getItem: key => this.storage.get(key) ?? null, setItem: (key, value) => { this.storage.set(key, value) }, removeItem: key => { this.storage.delete(key) },
  }));

  readonly handle: ChatPaneHandle = {
    show: async(event) => {
      this.sent.push(event);
      return this.controller.apply(event);
    },
    controller: shallowRef(this.controller),
  };
}

beforeEach(() => { localStorage.clear(); vi.mocked(ipcRenderer.invoke).mockReset() });

describe('URL-like chip titles', () => {
  it.each(['data:text/plain,token-abc', 'javascript:alert(1)', 'blob:https://example.com/9f2c', 'file:///Users/me/.ssh/id_rsa', 'mailto:me@example.com', 'about:blank'])(
    'drops the title %s and labels the chip by host + path', (title) => {
      // risk: secrets — a scheme-prefixed title can carry a token and would be stored as the chip label.
      const record = factory.create({ threadId: 'thread-root', toolCallId: 'call-1', status: 'shown', createdAt: 1, item: { kind: 'url', url: 'https://example.com/doc', title } });

      expect(record.item).toEqual({ kind: 'url', url: 'https://example.com/doc' });
      expect(record.label).toBe('example.com/doc');
    });

  it.each(['data:text/plain,token-abc', 'javascript:alert(1)', 'https://example.com/cb?token=token-abc'])(
    'drops the title %s from a stored artifact chip and renders the neutral label', (title) => {
      // risk: secrets — artifact chips must pass the same title filter when restored and rendered.
      const stored = { ...legacyChip('call-art', { kind: 'artifact', artifactId: 'art-1', title }), label: title };
      const pane = new PaneHarness();
      const wrapper = mount(PaneReferenceChip, { props: { msg: stored as any }, global: { provide: { [CHAT_PANE_CONTROLLER_KEY as symbol]: pane.handle } } });

      expect(factory.parse(stored)).toMatchObject({ label: 'Artifact', item: { kind: 'artifact', artifactId: 'art-1' } });
      expect(factory.parse(stored)!.item).not.toHaveProperty('title');
      expect(wrapper.get('.pane-ref-name').text()).toBe('Artifact');
      expect(wrapper.html()).not.toContain('token-abc');
      expect(wrapper.html()).not.toContain('alert(1)');
    });

  it('keeps an ordinary page title', () => {
    // risk: data accuracy — the filter must not strip normal titles.
    const record = factory.create({ threadId: 'thread-root', toolCallId: 'call-1', status: 'shown', createdAt: 1, item: { kind: 'url', url: 'https://example.com/doc', title: 'Quarterly plan' } });
    expect(record.label).toBe('Quarterly plan');
  });

  it.each(['data:text/html,<b>x</b>', 'blob:https://example.com/9f2c', 'javascript:alert(1)', 'file:///etc/passwd'])('never stores the item URL %s', (url) => {
    // risk: secrets / script injection — only sanitized http(s) origin + path may be stored as a chip URL.
    expect(() => factory.create({ threadId: 'thread-root', toolCallId: 'call-1', status: 'shown', createdAt: 1, item: { kind: 'url', url } })).toThrow();
    expect(factory.parse({ ...legacyChip('call-1', { kind: 'url', url }), id: 'pane-ref:thread-root:call-1' })).toBeNull();
  });
});

describe('restoring a chat from the browser cache', () => {
  it('load() sanitizes a legacy chip and drops one that no longer parses', () => {
    // risk: secrets — the cached copy written by an older build must not bring the token back.
    cacheLegacyThread();

    const restored = new LocalStoragePersister().load(threadId)!;
    const messages = restored.thread.messages as any[];

    expect(messages.map(message => message.id)).toEqual(['m-user', leakyUrlChip.id]);
    expect(JSON.stringify(restored)).not.toContain(SECRET);
    expect(messages[1]).toMatchObject({ label: 'example.com/share/doc', item: { kind: 'url', url: 'https://example.com/share/doc' } });
  });

  it('loadAsync() sanitizes the cache and the database fallback, and never re-caches the token', async() => {
    // risk: secrets — both restore paths (cache hit, DB fallback) must hand the transcript a clean chip.
    cacheLegacyThread();
    const persister = new LocalStoragePersister();
    expect(JSON.stringify(await persister.loadAsync(threadId))).not.toContain(SECRET);

    localStorage.clear();
    vi.mocked(ipcRenderer.invoke).mockResolvedValue({ success: true, data: legacyState() });
    const fromDb = await persister.loadAsync(threadId);

    expect(vi.mocked(ipcRenderer.invoke)).toHaveBeenCalledWith('chat-messages:load', threadId);
    expect((fromDb!.thread.messages as any[]).map(message => message.id)).toEqual(['m-user', leakyUrlChip.id]);
    expect(JSON.stringify(fromDb)).not.toContain(SECRET);
    expect(localStorage.getItem(`chat:thread:${ threadId }`)).not.toContain(SECRET);
  });
});

describe('a stored chip renders and clicks only what re-validates', () => {
  it('a legacy chip shows the clean label and reopens the URL without its query', async() => {
    // risk: secrets — the chip label is on screen and a click reopens the URL; neither may carry the stored token.
    const pane = new PaneHarness();
    const wrapper = mount(PaneReferenceChip, { props: { msg: leakyUrlChip as any }, global: { provide: { [CHAT_PANE_CONTROLLER_KEY as symbol]: pane.handle } } });

    expect(wrapper.html()).not.toContain(SECRET);
    expect(wrapper.get('.pane-ref-name').text()).toBe('example.com/share/doc');

    await wrapper.get('button').trigger('click');

    expect(pane.sent).toHaveLength(1);
    expect(pane.sent[0].item).toEqual({ kind: 'url', url: 'https://example.com/share/doc' });
  });

  it('a chip that does not parse renders nothing and cannot be clicked', () => {
    // risk: script injection — a javascript: URL stored by an older build must never reach the pane.
    const pane = new PaneHarness();
    const wrapper = mount(PaneReferenceChip, { props: { msg: scriptChip as any }, global: { provide: { [CHAT_PANE_CONTROLLER_KEY as symbol]: pane.handle } } });

    expect(wrapper.find('button').exists()).toBe(false);
    expect(wrapper.html()).not.toContain(SECRET);
    expect(pane.sent).toHaveLength(0);
  });
});
