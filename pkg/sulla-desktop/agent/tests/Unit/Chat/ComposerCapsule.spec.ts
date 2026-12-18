// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick, ref, type Ref } from 'vue';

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
    declare remote: Ref<boolean>;
    declare running: Ref<boolean>;
    declare bound: Ref<unknown>;
    declare selected: Ref<unknown>;
    declare chosen: Ref<boolean>;
    declare models: Ref<{ providerId: string; modelId: string }[]>;
    declare model: Ref<unknown>;
    declare pickerDevices: Ref<unknown[]>;
    declare status: Ref<string>;
    declare note: Ref<string>;
    declare select: Mock<(selected: unknown) => void>;
    declare sendDraft: Mock;
    declare canSend: Mock<() => boolean>;
    declare refresh: Mock;
    declare mount: Mock;
    declare dispose: Mock;
    constructor() {
      const device = { id: 'fixture-device', name: 'Fixture device', online: true, models: [{ providerId: 'openai', modelId: 'gpt-4o-mini' }] };
      this.remote = ref(false);
      this.running = ref(false);
      this.bound = ref(undefined);
      this.selected = ref(undefined);
      this.chosen = ref(false);
      this.models = ref(device.models);
      this.model = ref(undefined);
      this.pickerDevices = ref([device]);
      this.status = ref('Disconnected');
      this.note = ref('');
      this.select = vi.fn((selected: unknown) => { this.selected.value = selected; this.chosen.value = true; });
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
import type { Message } from '@pkg/pages/chat/models/Message';
import type { StatusRollupItem } from '@pkg/pages/chat/components/composer/StatusRollupQueue';
import Composer from '@pkg/pages/chat/components/composer/Composer.vue';

describe('Capsule chat composer', () => {
  let controller: ChatController;
  let wrapper: VueWrapper | undefined;
  let focus: ReturnType<typeof vi.spyOn> | undefined;
  let activityFixture: {
    threadId: Ref<string | undefined>;
    checkIns: Ref<StatusRollupItem[]>;
    projection: Ref<{ agents: { state: 'working' | 'quiet' | 'done' }[] }>; statusItemShown: ReturnType<typeof vi.fn>;
    setRunActive: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    fixture.ipc.invoke.mockClear();
    fixture.ipc.invoke.mockImplementation(async(channel: string) => channel === 'files-ui:recent-references' ? [] : null);
    fixture.remoteSessions.length = 0;
    fixture.voiceAdapters.length = 0;
    fixture.useCases = null;
    focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    controller = new ChatController();
    const statusThreadId = ref<string | undefined>();
    const checkIns = ref<StatusRollupItem[]>([]);
    const statusItemShown = vi.fn(), projection = ref({ agents: [] as { state: 'working' | 'quiet' | 'done' }[] });
    const setRunActive = vi.fn();
    activityFixture = { threadId: statusThreadId, checkIns, projection, statusItemShown, setRunActive };
    wrapper = mount(Composer, {
      props: { reportingLevel: 'debug' },
      global: {
        provide: {
          [ChatControllerKey as symbol]: controller,
          [AGENT_STATE_CLIENT_KEY as symbol]: { snapshot: ref({ rows: [] }) },
          [THREAD_AGENT_ACTIVITY_KEY as symbol]: {
            checkIns, projection,
            attachConsumer: vi.fn(),
            detachConsumer: vi.fn(),
            consumeCheckIns: vi.fn(),
            statusItemShown,
            runEpoch: ref(0),
            setRunActive,
          },
          'chat:activity-context': { backendThreadId: statusThreadId },
          'chat:is-active': ref(true),
        },
        stubs: {
          CommandPopover: { template: '<div class="command-popover-stub" />' },
          ShelfPanel: true,
          ThreadStatusLine: { template: '<div class="thread-status-stub"><slot name="end" /></div>' },
          ComposerVoicePanel: true,
        },
      },
    });
  });

  afterEach(() => {
    wrapper?.unmount();
    controller?.dispose();
    focus?.mockRestore();
    wrapper = undefined;
  });

  function capsule(): VueWrapper {
    if (!wrapper) throw new Error('Composer fixture is not mounted.');
    return wrapper;
  }

  /** The halo breathes through its scoped CSS class; the capsule carries one breath half-cycle. */
  function expectBreathing(duration: string | false): void {
    expect(capsule().get('.composer-halo--breathing').classes().includes('is-breathing')).toBe(duration !== false);
    expect((capsule().get('.composer-halo--breathing').element as HTMLElement).style.animation).toBe('');
    if (duration) expect((capsule().get('.composer-capsule').element as HTMLElement).style.getPropertyValue('--glow-breath-duration')).toBe(duration);
  }

  function textarea(): HTMLTextAreaElement {
    return capsule().get('textarea.input').element as HTMLTextAreaElement;
  }

  function keydown(init: KeyboardEventInit, keyCode?: number): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    if (keyCode !== undefined) Object.defineProperty(event, 'keyCode', { get: () => keyCode });
    textarea().dispatchEvent(event);
    return event;
  }

  it('keeps the glow breathing through multi-tool and sub-agent runs while respecting host visibility', async() => {
    // risk: availability — a busy thread must keep the Capsule run indicator active independent of event frequency.
    controller.send('Start a local fixture run.');
    await flushPromises();
    expect(capsule().get('.composer-capsule').classes()).toContain('is-running');

    const messageId = controller.messages.value[0]!.id;
    ['search', 'write'].forEach(tool => { controller.transitionRun({ type: 'spawnTool', messageId, tool }); expect(controller.isRunning.value).toBe(true); controller.transitionRun({ type: 'toolDone' }); expect(controller.isRunning.value).toBe(true); });
    expectBreathing('2.2s');
    expect(activityFixture.setRunActive).toHaveBeenLastCalledWith(true, true);

    const visibilityState = vi.spyOn(document, 'visibilityState', 'get');
    visibilityState.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await flushPromises();
    expect(capsule().get('.composer-capsule').classes()).toContain('document-hidden');
    expectBreathing(false);
    visibilityState.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await flushPromises();
    expect(capsule().get('.composer-capsule').classes()).not.toContain('document-hidden');
    expectBreathing('2.2s');
    visibilityState.mockRestore();

    // risk: availability (G1) — Sulla visible while another app has focus is still watched; the glow keeps breathing.
    focus?.mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
    await flushPromises();
    expect(capsule().get('.composer-capsule').classes()).not.toContain('document-hidden');
    expect(capsule().get('.composer-capsule').classes()).toContain('is-running');
    expectBreathing('2.2s');

    // Hidden while unfocused still pauses.
    const hiddenAgain = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await flushPromises();
    expect(capsule().get('.composer-capsule').classes()).toContain('document-hidden');
    expectBreathing(false);
    hiddenAgain.mockRestore();
    document.dispatchEvent(new Event('visibilitychange'));

    focus?.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    await flushPromises();
    expect(capsule().get('.composer-capsule').classes()).not.toContain('document-hidden');
    expectBreathing('2.2s');
    controller.stop();
    await flushPromises();
    expect(capsule().get('.composer-capsule').classes()).not.toContain('is-running'); expectBreathing(false);

    const remote = fixture.remoteSessions.at(-1);
    activityFixture.projection.value.agents = [{ state: 'working' }]; await flushPromises();
    expect(capsule().get('.composer-capsule').classes()).toEqual(expect.arrayContaining(['is-running', 'glow-on']));
    expectBreathing('3.8s');
    // Sub-agents only: the status line stays live (same rule as the glow) while the chart root is idle.
    expect(activityFixture.setRunActive).toHaveBeenLastCalledWith(true, false);
    activityFixture.projection.value.agents = [{ state: 'quiet' }]; remote.remote.value = true; remote.running.value = true;
    await flushPromises();
    expect(capsule().get('.composer-capsule').classes()).toContain('is-running');
    remote.running.value = false; await flushPromises();
    expect(capsule().get('.composer-capsule').classes()).not.toContain('is-running'); expectBreathing(false);
    expect(activityFixture.setRunActive).toHaveBeenLastCalledWith(false, false);
  });

  it('relays a newly shown mounted roll-up item through the shared chat activity path', async() => {
    // risk: missed live feedback — the status line must notify shared chart activity only when it actually shows an item.
    vi.useFakeTimers();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    activityFixture.projection.value.agents = [{ state: 'working' }];
    activityFixture.threadId.value = 'thread-1';
    const first: StatusRollupItem = {
      key: 'rollup-one', threadId: 'thread-1', agentId: 'agent-one', agentName: 'Worker One',
      text: 'First check-in', observedAt: Date.now(),
    };
    const second: StatusRollupItem = {
      ...first, key: 'rollup-two', agentId: 'agent-two', agentName: 'Worker Two', text: 'Second check-in', observedAt: Date.now() + 1,
    };
    activityFixture.checkIns.value = [first];
    await flushPromises();
    expect(activityFixture.statusItemShown).not.toHaveBeenCalled();

    activityFixture.checkIns.value = [first, second];
    await nextTick();
    vi.advanceTimersByTime(1_500);
    await flushPromises();

    expect(activityFixture.statusItemShown).toHaveBeenCalledWith(expect.objectContaining({
      key: second.key,
      agentId: second.agentId,
      threadId: second.threadId,
    }));
  });

  it('pulses stream and observed check-in events even when the parent fills the status slot', async() => {
    // risk: availability — live reply text and queued worker activity keep the capsule responsive without the fallback line.
    capsule().unmount();
    const checkIns = ref<StatusRollupItem[]>([]);
    const activity = { checkIns, projection: ref({}), chartRoot: ref(null), runEpoch: ref(0), setRunActive: vi.fn() };
    wrapper = mount(Composer, {
      props: { reportingLevel: 'debug' },
      slots: { 'status-line': '<span class="parent-status">Parent status</span>' },
      global: {
        provide: {
          [ChatControllerKey as symbol]: controller,
          [AGENT_STATE_CLIENT_KEY as symbol]: { snapshot: ref({ rows: [] }) },
          [THREAD_AGENT_ACTIVITY_KEY as symbol]: activity,
          'chat:activity-context': { backendThreadId: ref('thread-a') },
          'chat:is-active': ref(true),
        },
        stubs: {
          CommandPopover: { template: '<div class="command-popover-stub" />' },
          ShelfPanel: true,
          ThreadStatusLine: { template: '<div class="thread-status-stub"><slot name="end" /></div>' },
          ComposerVoicePanel: true,
        },
      },
    });
    expect(capsule().get('.parent-status').text()).toBe('Parent status');

    controller.send('Run while observing the status capsule.');
    await flushPromises();
    const streaming = {
      id: 'streaming-glow' as Message['id'],
      kind: 'streaming',
      createdAt: Date.now(),
      startedAt: Date.now(),
      text: 'First chunk',
    } as Message;
    controller.appendMessage(streaming);
    await flushPromises();
    controller.updateMessage(streaming.id, { text: 'First chunk plus more' } as Partial<Message>);
    await flushPromises();
    expect(capsule().get('.composer-capsule').classes()).toContain('glow-stream');

    checkIns.value = [{
      key: 'worker-event', threadId: 'thread-a', agentId: 'worker-job:0', agentName: 'Worker',
      kind: 'agent', text: 'Worker action', observedAt: Date.now(), role: 'worker',
    }];
    await flushPromises();
    expect(capsule().get('.composer-capsule').classes()).toContain('glow-soft');
  });

  it('does not send during IME composition or keyCode 229, preserves Shift+Enter, and sends on plain Enter', async() => {
    // risk: data integrity — composing IME text must never submit a partial message.
    const field = capsule().get('textarea.input');
    await field.setValue('日本語');

    const composing = keydown({ key: 'Enter', isComposing: true });
    expect(composing.defaultPrevented).toBe(false);
    const legacyIme = keydown({ key: 'Enter' }, 229);
    expect(legacyIme.defaultPrevented).toBe(false);
    expect(controller.messages.value).toHaveLength(0);

    const newline = keydown({ key: 'Enter', shiftKey: true });
    expect(newline.defaultPrevented).toBe(false);
    expect(controller.messages.value).toHaveLength(0);

    const send = keydown({ key: 'Enter' });
    expect(send.defaultPrevented).toBe(true);
    expect(controller.messages.value.map(message => message.kind === 'user' ? message.text : '')).toEqual(['日本語']);
  });

  it('queues the next draft through ChatController and removes it through QueueStrip', async() => {
    // risk: data integrity — a second submission during an active run must be queued rather than lost or sent twice.
    await capsule().get('textarea.input').setValue('first message');
    keydown({ key: 'Enter' });
    await flushPromises();
    await capsule().get('textarea.input').setValue('next message');
    keydown({ key: 'Enter' });
    await flushPromises();

    expect(controller.queue.value.map(message => message.text)).toEqual(['next message']);
    await capsule().get('.queue .rm').trigger('click');
    expect(controller.queue.value).toHaveLength(0);
  });

  it('keeps moved attachment, reply and use-case controls actionable', async() => {
    // risk: data integrity — context can still be removed or selected after its stack moves above the pill.
    controller.stageAttachment({ id: 'attachment-1', name: 'notes.txt', size: 20, kind: 'file', fileRef: { mime: 'text/plain' } } as any);
    window.dispatchEvent(new CustomEvent('chat:reply', { detail: { threadId: controller.thread.value.id, excerpt: 'Selected context' } }));
    fixture.useCases.open.value = true;
    const suggestion = { type: 'skill', slug: 'summarize', title: 'Summarize', description: 'Create a short summary' };
    fixture.useCases.strip.items.push(suggestion);
    await flushPromises();

    await capsule().get('.attach-tray .rm').trigger('click');
    await capsule().get('.reply-chip-x').trigger('click');
    await capsule().get('.usecase-row').trigger('click');
    expect(controller.staged.value).toHaveLength(0);
    expect(capsule().find('.reply-chip').exists()).toBe(false);
    expect(fixture.useCases.pick).toHaveBeenCalledWith(suggestion);
  });

  it('preserves the environment picker and remote model event bindings', async() => {
    // risk: routing — choosing an environment or its model must update the remote draft target without creating a new chat.
    const remote = fixture.remoteSessions.at(-1);
    await capsule().get('.environment-pill').trigger('click');
    const choice = capsule().findAll('.environment-menu button').find(button => button.text().includes('Fixture device'));
    expect(choice).toBeDefined();
    await choice!.trigger('click');
    expect(remote.select).toHaveBeenCalledWith(remote.pickerDevices.value[0]);

    remote.remote.value = true;
    await flushPromises();
    await capsule().get('select.remote-model').setValue(JSON.stringify(['openai', 'gpt-4o-mini']));
    expect(remote.model.value).toEqual(remote.models.value[0]);
  });

  // Story: A desktop user sees the EnvironmentPicker only when at least one other paired device exists (online or offline) or a remote thread is bound/selected so solo-device composers stay uncluttered
  // Asked: 2026-12-18 · Source: Jonathon's mobile-relay / coding-manager epic directive (PR #4235)
  // Catches: EnvironmentPicker showing with zero other paired devices on a local chat, or hiding when an offline paired device or bound/selected remote thread exists
  it('hides EnvironmentPicker with no other paired devices and shows it for online devices, offline devices, or a remote thread', async() => {
    const remote = fixture.remoteSessions.at(-1);

    // 1. No other paired devices and local thread -> hidden.
    remote.pickerDevices.value = [];
    remote.remote.value = false;
    await flushPromises();
    expect(capsule().find('[aria-label="Environment"]').exists()).toBe(false);

    // 2. At least one online paired device -> shown and selectable.
    const onlineDevice = { id: 'host-online', name: 'Studio Mac', online: true, models: [{ providerId: 'openai', modelId: 'gpt-4o-mini' }] };
    remote.pickerDevices.value = [onlineDevice];
    await flushPromises();
    expect(capsule().find('[aria-label="Environment"]').exists()).toBe(true);
    await capsule().get('[aria-label="Environment"]').trigger('click');
    const onlineOption = capsule().findAll('.environment-menu button').find(button => button.text().includes('Studio Mac'));
    expect(onlineOption).toBeDefined();
    expect(onlineOption!.attributes('disabled')).toBeUndefined();

    // 3. Only an offline paired device (zero online) -> still shown, with offline device disabled.
    const offlineDevice = { id: 'host-offline', name: 'Office Mini', online: false, models: [] };
    remote.pickerDevices.value = [offlineDevice];
    await flushPromises();
    expect(capsule().find('[aria-label="Environment"]').exists()).toBe(true);
    const offlineOption = capsule().findAll('.environment-menu button').find(button => button.text().includes('Office Mini'));
    expect(offlineOption).toBeDefined();
    expect(offlineOption!.attributes('disabled')).toBeDefined();

    // 4. Zero paired devices in inventory, but a remote thread is bound/selected -> still shown.
    remote.pickerDevices.value = [];
    remote.remote.value = true;
    await flushPromises();
    expect(capsule().find('[aria-label="Environment"]').exists()).toBe(true);
  });

  it('opens the existing model modal from the relocated model chip', async() => {
    // risk: routing — relocating the chip must still open the existing model selector instead of losing access to it.
    const openModal = vi.spyOn(controller, 'openModal');
    await capsule().get('.composer-agent-picker .model-btn').trigger('click');
    expect(openModal).toHaveBeenCalledWith('model');
  });

  it('removes visibility listeners when the composer unmounts', () => {
    // risk: resource lifecycle — remounted chats must not retain stale visibility handlers.
    const removeDocumentListener = vi.spyOn(document, 'removeEventListener');
    capsule().unmount();
    wrapper = undefined;
    expect(removeDocumentListener).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    removeDocumentListener.mockRestore();
  });

  it('opens attachment controls, toggles mic, sends, and stops through their real components', async() => {
    // risk: user interaction — primary action controls must keep their original handlers after the layout change.
    await capsule().get('.attach-btn').trigger('click');
    await flushPromises();
    expect(capsule().find('.files-attach-menu[role="menu"]').exists()).toBe(true);

    await capsule().get('.mic-btn').trigger('click');
    expect(fixture.voiceAdapters.at(-1).toggle).toHaveBeenCalledTimes(1);

    await capsule().get('textarea.input').setValue('send from capsule');
    await capsule().get('.composer-send').trigger('click');
    await flushPromises();
    expect(controller.isRunning.value).toBe(true);
    expect(controller.messages.value.some(message => message.kind === 'user' && message.text === 'send from capsule')).toBe(true);

    await capsule().get('.composer-send.running').trigger('click');
    await flushPromises();
    expect(controller.isRunning.value).toBe(false);
  });

  it('turns the Send button into Stop during a run and into Continue only for a limit pause', async() => {
    // risk: execution control — Stop lives in the Send button; Continue resumes a limit-paused run on click only.
    controller.send('local run');
    await flushPromises();
    expect(capsule().find('.run-controls').exists()).toBe(false);
    const stop = capsule().get('.composer-send');
    expect(stop.attributes('aria-label')).toBe('Stop');
    await stop.trigger('click');
    await flushPromises();
    expect(controller.isRunning.value).toBe(false);
    expect(capsule().get('.composer-send').attributes('aria-label')).toBe('Send message');

    controller.send('start a second fixture run');
    await flushPromises();
    controller.transitionRun({ type: 'hitLimit' });
    await flushPromises();
    expect(controller.isRunning.value).toBe(false);
    expect(capsule().get('.composer-send').attributes('aria-label')).toBe('Continue');

    const enter = keydown({ key: 'Enter' });
    await flushPromises();
    expect(enter.defaultPrevented).toBe(true);
    expect(controller.isRunning.value).toBe(false);
    expect(controller.runState.value.phase).toBe('paused');

    await capsule().get('textarea.input').setValue('a new question');
    expect(capsule().get('.composer-send').attributes('aria-label')).toBe('Send message');
    await capsule().get('textarea.input').setValue('');
    expect(capsule().get('.composer-send').attributes('aria-label')).toBe('Continue');

    await capsule().get('.composer-send').trigger('click');
    await flushPromises();
    expect(controller.isRunning.value).toBe(true);
  });
});
