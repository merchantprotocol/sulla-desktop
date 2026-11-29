// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { ref } from 'vue';

const fixture = vi.hoisted(() => ({
  ipc: {
    invoke: vi.fn(async(channel: string) => channel === 'files-ui:recent-references' ? [] : null),
    on: vi.fn(),
    removeListener: vi.fn(),
    send: vi.fn(),
  },
  remoteSessions: [] as any[],
  voiceAdapters: [] as any[],
  useCases: null as any,
}));

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: fixture.ipc }));
vi.mock('@pkg/composables/useBrowserTabs', () => ({ useBrowserTabs: () => ({ createTab: vi.fn(() => ({ id: 'fixture-tab' })) }) }));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: vi.fn(async(_key: string, fallback: unknown) => fallback), set: vi.fn() } }));
vi.mock('@pkg/pages/chat/composables/useArtifactMentions', () => ({ useArtifactMentions: () => ({ prefetch: vi.fn(), list: vi.fn(async() => []) }) }));
vi.mock('@pkg/pages/chat/composables/useCommandPopover', () => ({ useCommandPopover: vi.fn() }));
vi.mock('@pkg/pages/chat/composables/useSelectionLabel', async() => {
  const { computed } = await import('vue');
  return { useSelectionLabel: () => ({ label: computed(() => 'Fixture model'), title: computed(() => 'Fixture model') }) };
});
vi.mock('@pkg/pages/chat/composables/useUseCaseSuggestions', async() => {
  const { reactive, ref } = await import('vue');
  return {
    useUseCaseSuggestions: () => {
      const state = {
        intent: ref(null),
        open: ref(false),
        strip: reactive({ items: [], active: -1, latencyMs: 0 }),
        directive: {
          compose: (_intent: unknown, text: string) => text,
          label: (intent: any) => ({ verb: 'Use', title: intent.item.title }),
          metadata: () => ({}),
          routeAgentId: () => undefined,
        },
        onKeydown: vi.fn(() => false),
        pick: vi.fn(),
        reset: vi.fn(),
        dismiss: vi.fn(),
        removeIntent: vi.fn(),
      };
      fixture.useCases = state;
      return state;
    },
  };
});
vi.mock('@pkg/pages/chat/services/VoiceSessionAdapter', async() => {
  class VoiceSessionAdapter {
    constructor() { fixture.voiceAdapters.push(this); }
    toggle = vi.fn();
    stop = vi.fn();
    dispose = vi.fn();
    handleDeactivated = vi.fn();
  }
  return { VoiceSessionAdapter };
});
vi.mock('@pkg/pages/chat/services/RemoteChatSession', async() => {
  const { ref } = await import('vue');
  class RemoteChatSession {
    constructor() {
      const device = { id: 'fixture-device', name: 'Fixture device', online: true, models: [{ providerId: 'openai', modelId: 'gpt-4o-mini' }] };
      this.remote = ref(false);
      this.available = ref(true);
      this.running = ref(false);
      this.bound = ref(undefined);
      this.selected = ref(undefined);
      this.chosen = ref(false);
      this.models = ref(device.models);
      this.model = ref(undefined);
      this.pickerDevices = ref([device]);
      this.status = ref('Disconnected');
      this.note = ref('');
      this.select = vi.fn(selected => { this.selected.value = selected; this.chosen.value = true; });
      this.sendDraft = vi.fn();
      this.canSend = vi.fn(() => true);
      this.refresh = vi.fn();
      this.mount = vi.fn();
      this.dispose = vi.fn();
      fixture.remoteSessions.push(this);
    }
  }
  return { RemoteChatSession };
});
vi.mock('@pkg/composables/useFocusGuard', () => ({ useFocusGuard: vi.fn() }));

import { AGENT_STATE_CLIENT_KEY } from '@pkg/services/agentState/AgentStateInjection';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import { THREAD_AGENT_ACTIVITY_KEY } from '@pkg/pages/chat/composables/useThreadAgentActivity';
import type { StatusRollupItem } from '@pkg/pages/chat/components/composer/StatusRollupQueue';
import Composer from '@pkg/pages/chat/components/composer/Composer.vue';
import StatusRollup from '@pkg/pages/chat/components/composer/StatusRollup.vue';

describe('the status row above the capsule composer', () => {
  let controller: ChatController | undefined;
  let wrapper: VueWrapper | undefined;

  afterEach(() => {
    wrapper?.unmount();
    controller?.dispose();
    wrapper = undefined;
    controller = undefined;
  });

  it('keeps the agents\' live status line for this chat, with no side-panel toggle left beside it', async() => {
    // risk: agent actions must stay visible above the message box once the side drawer and its toggle are gone.
    controller = new ChatController();
    const attachConsumer = vi.fn();
    wrapper = mount(Composer, {
      props:  { reportingLevel: 'debug' },
      global: {
        provide: {
          [ChatControllerKey as symbol]:        controller,
          [AGENT_STATE_CLIENT_KEY as symbol]:   { snapshot: ref({ rows: [] }) },
          [THREAD_AGENT_ACTIVITY_KEY as symbol]: {
            checkIns:        ref<StatusRollupItem[]>([]),
            projection:      ref({ agents: [] }),
            rootFallback:    ref<StatusRollupItem | null>(null),
            runEpoch:        ref(0),
            attachConsumer,
            detachConsumer:  vi.fn(),
            consumeCheckIns: vi.fn(),
            statusItemShown: vi.fn(),
            setRunActive:    vi.fn(),
          },
          'chat:activity-context': { backendThreadId: ref('thread-status') },
          'chat:is-active':        ref(true),
        },
        stubs: {
          CommandPopover:    { template: '<div />' },
          ShelfPanel:        true,
          ThreadStatusLine:  { template: '<div />' },
          ComposerVoicePanel: true,
        },
      },
    });
    await flushPromises();

    const rollup = wrapper.getComponent(StatusRollup);
    expect(rollup.props('threadId')).toBe('thread-status');
    expect(attachConsumer).toHaveBeenCalled();
    const statusRow = wrapper.get('.dock-status');
    expect(statusRow.findAll('button').filter(button => !rollup.element.contains(button.element))).toHaveLength(0);
    expect(wrapper.find('.dock-move').exists()).toBe(false);
    expect(wrapper.find('.dock-divider').exists()).toBe(false);
    expect(wrapper.find('[aria-label^="Open the side panel"]').exists()).toBe(false);
  });
});
