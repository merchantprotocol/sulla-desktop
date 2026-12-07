// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Edit/Write diffs carry raw agent-written source. PatchBlock, its "Open file" code pane and
// "Copy patch" treat each line's text as HTML, so the real adapter must hand them escaped text.
import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import { ChatController } from '@pkg/pages/chat/controller/ChatController';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: {} }));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));

const HOSTILE = '<img src=x onerror="window.__patchPwned = 1"><script>window.__patchPwned = 2</script> & \'q\'';

async function adapterFor(controller: ChatController, backend: any[]) {
  const { PersonaAdapter } = await import('@pkg/pages/chat/services/PersonaAdapter');
  const { VoiceTranscriptTagger } = await import('@pkg/pages/chat/services/VoiceTranscriptTagger');
  const adapter: any = Object.create(PersonaAdapter.prototype);

  Object.assign(adapter, {
    controller,
    ci:                     { messages: ref(backend), graphRunning: ref(false) },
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

  return adapter;
}

describe('agent-written patch lines render as text', () => {
  it('shows hostile source literally and never as markup', async() => {
    // risk: authorization — markup in a diff would run in the chat page, which can answer approvals
    const controller = new ChatController();
    const filePatch = { path: 'src/evil.html', stat: { added: 1, removed: 0 }, hunks: [{ lines: [{ n: 1, text: HOSTILE, op: 'add' }] }] };
    const adapter = await adapterFor(controller, [{ id: 'patch-1', role: 'assistant', kind: 'file_patch', filePatch }]);

    adapter.syncMessages();
    const patch = controller.messages.value.find(message => message.kind === 'patch') as any;
    const rendered = document.createElement('span');

    rendered.innerHTML = patch.hunks[0].lines[0].text;
    expect(rendered.querySelector('img, script')).toBeNull();
    expect(rendered.textContent).toBe(HOSTILE);
    expect((window as any).__patchPwned).toBeUndefined();
    controller.dispose();
  });
});
