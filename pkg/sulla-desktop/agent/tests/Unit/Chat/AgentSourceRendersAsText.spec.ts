// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Patch and code lines are agent-written source. The chat page may answer approvals, so
// that source must show as text wherever it comes from: a fresh reply, a thread saved by an
// older build, a page of older history, or a code pane kept across a restart.
import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import CodeArtifact from '@pkg/pages/chat/components/artifact/panes/CodeArtifact.vue';
import ChannelMessage from '@pkg/pages/chat/components/channel/ChannelMessage.vue';
import PatchBlock from '@pkg/pages/chat/components/patch/PatchBlock.vue';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(() => Promise.resolve([])), send: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));

const HOSTILE = '<img src=x onerror="window.__srcPwned = 1"><script>window.__srcPwned = 2</script> & \'q\'';
const ENTITY = 'const lt = "&lt;b&gt;";';

function patchMessage(id: string, lines: string[]): any {
  return {
    id, kind: 'patch', createdAt: 1, path: 'src/evil.html', state: 'applied',
    stat:  { added: lines.length, removed: 0 },
    hunks: [{ lines: lines.map((text, i) => ({ n: i + 1, text, op: 'add' })) }],
  };
}

function codeArtifact(): any {
  return {
    id: 'art-code-1', kind: 'code', name: 'evil.html', status: 'idle', createdAt: 1, updatedAt: 1,
    payload: { path: 'src/evil.html', language: 'html', lines: [{ n: 1, text: HOSTILE, op: 'context' }, { n: 2, text: ENTITY, op: 'context' }] },
  };
}

/** A thread as an older build saved it: raw patch lines and a local code pane. */
function preUpgradeController(): ChatController {
  const saved = new ChatController().serialize();
  saved.thread = { ...saved.thread, messages: [patchMessage('patch-old', [HOSTILE, ENTITY])] };
  saved.artifacts = [codeArtifact()];
  saved.activeArtifactId = 'art-code-1' as any;
  return new ChatController({ hydrateFrom: saved });
}

function expectInert(html: Element, expected: string[]): void {
  expect(html.querySelector('img, script, iframe, svg, a')).toBeNull();
  for (const text of expected) expect(html.textContent).toContain(text);
  expect((window as any).__srcPwned).toBeUndefined();
}

async function mountPatch(controller: ChatController, msg: any) {
  const card = mount(PatchBlock, { props: { msg }, global: { provide: { [ChatControllerKey as symbol]: controller } } });
  await card.find('.wb-head').trigger('click');
  await card.vm.$nextTick();
  return card;
}

describe('agent-written source shows as text', () => {
  it('renders a patch restored from an older saved thread as text, and copies it verbatim', async() => {
    // risk: authorization — markup saved by an older build would run in a page that can answer approvals
    const controller = preUpgradeController();
    const msg = controller.messages.value.find(message => message.kind === 'patch');
    const writes: string[] = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (t: string) => { writes.push(t); return Promise.resolve() } } });

    const card = await mountPatch(controller, msg);
    expectInert(card.element, [HOSTILE, ENTITY]);
    await card.findAll('.pb-btn').find(b => b.text().startsWith('Copy'))!.trigger('click');
    expect(writes[0]).toBe(`+${ HOSTILE }\n+${ ENTITY }`);
    controller.dispose();
  });

  it('renders a patch from a page of older history as text', async() => {
    // risk: authorization — paged history rows reach the transcript without going through the reply mapper
    const controller = new ChatController();
    controller.prependOlder([patchMessage('patch-paged', [HOSTILE])]);
    const msg = controller.messages.value.find(message => message.kind === 'patch');

    const card = await mountPatch(controller, msg);
    expectInert(card.element, [HOSTILE]);
    controller.dispose();
  });

  it('renders a code pane kept across a restart as text, including literal entities', () => {
    // risk: authorization — a retained code pane is shown again without being re-mapped
    const controller = preUpgradeController();
    const artifact = controller.artifacts.value.list.find(a => a.kind === 'code') as any;

    const pane = mount(CodeArtifact, { props: { payload: artifact.payload } });
    expectInert(pane.element, [HOSTILE, ENTITY]);
    controller.dispose();
  });

  it('preserves literal entities in both persistent code projections', async() => {
    const { PersonaAdapter } = await import('@pkg/pages/chat/services/PersonaAdapter');
    const { ChatPaneArtifactSource } = await import('@pkg/pages/chat/services/pane/ChatPaneArtifactSource');
    const adapter = Object.create(PersonaAdapter.prototype);
    const record = { id: 'persistent', kind: 'code', name: 'sample.html', content: [HOSTILE, ENTITY].join('\n') } as any;
    for (const artifact of [adapter.mapPersistentArtifact(record), new ChatPaneArtifactSource({} as any).map(record)]) {
      const pane = mount(CodeArtifact, { props: { payload: artifact.payload } });
      expectInert(pane.element, [HOSTILE, ENTITY]);
      pane.unmount();
    }
  });

  it('opens a patch as a code pane that still shows the source as text', async() => {
    // risk: authorization — "Open file" copies patch lines into the code pane
    const controller = new ChatController();
    controller.prependOlder([patchMessage('patch-paged', [HOSTILE, ENTITY])]);
    const msg = controller.messages.value.find(message => message.kind === 'patch');
    const card = await mountPatch(controller, msg);
    await card.findAll('.pb-btn').find(b => b.text() === 'Open file')!.trigger('click');
    const opened = controller.artifacts.value.list.find(a => a.id === controller.artifacts.value.activeId) as any;

    const pane = mount(CodeArtifact, { props: { payload: opened.payload } });
    expectInert(pane.element, [HOSTILE, ENTITY]);
    controller.dispose();
  });

  it('shows another agent\'s channel message as text', () => {
    // risk: authorization — agent channel text is agent-written
    const card = mount(ChannelMessage, { props: { msg: { id: 'c1', kind: 'channel', createdAt: 1, agent: 'Heartbeat', channel: 'heartbeat', text: HOSTILE } as any } });
    expectInert(card.element.querySelector('.body')!, [HOSTILE]);
  });
});

describe('fresh replies keep source raw for the text sinks', () => {
  it('maps an Edit/Write diff without escaping, so it is not shown double-escaped', async() => {
    // risk: data — escaping at mapping and rendering as text would show &lt; instead of <
    const { PersonaAdapter } = await import('@pkg/pages/chat/services/PersonaAdapter');
    const { VoiceTranscriptTagger } = await import('@pkg/pages/chat/services/VoiceTranscriptTagger');
    const controller = new ChatController();
    const adapter: any = Object.create(PersonaAdapter.prototype);
    const filePatch = { path: 'src/evil.html', stat: { added: 1, removed: 0 }, hunks: [{ lines: [{ n: 1, text: HOSTILE, op: 'add' }] }] };
    Object.assign(adapter, {
      controller,
      ci:                     { messages: ref([{ id: 'patch-1', role: 'assistant', kind: 'file_patch', filePatch }]), graphRunning: ref(false) },
      seen:                   new Set(),
      optimisticUserMessages: new Map(),
      pendingA2aStatuses:     new Map(),
      firstSeenAt:            new Map(),
      firstCompletedAt:       new Map(),
      seenRunning:            new Set(),
      lastMappedHash:         new Map(),
      lastRawSignature:       new Map(),
      decisionStatus:         new Map(),
      decisionExpiry:         new Map(),
      voiceTranscriptTagger:  new VoiceTranscriptTagger(),
    });

    adapter.syncMessages();
    const msg = controller.messages.value.find(message => message.kind === 'patch') as any;
    const card = await mountPatch(controller, msg);
    expectInert(card.element, [HOSTILE]);
    controller.dispose();
  });
});
