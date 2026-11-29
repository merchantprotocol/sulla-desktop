// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(async() => null), on: vi.fn(), removeListener: vi.fn(), send: vi.fn() } }));

import ChatPaneArtifactBody from '@pkg/pages/chat/components/artifact/pane/ChatPaneArtifactBody.vue';
import { ChatController, type ArtifactOpenRequest } from '@pkg/pages/chat/controller/ChatController';
import type { Artifact } from '@pkg/pages/chat/models/Artifact';
import { ChatPaneLocalArtifactBridge, CHAT_PANE_LOCAL_ARTIFACTS_KEY } from '@pkg/pages/chat/services/pane/ChatPaneLocalArtifactBridge';
import { ChatPaneServices } from '@pkg/pages/chat/services/pane/ChatPaneServices';
import type { ArtifactId } from '@pkg/pages/chat/types/chat';

class MemoryStorage {
  private readonly values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  setItem(key: string, value: string): void { this.values.set(key, value) }
  removeItem(key: string): void { this.values.delete(key) }
}

function services(): ChatPaneServices {
  return new ChatPaneServices({
    ipc:              { invoke: vi.fn(async() => null), on: vi.fn(), removeListener: vi.fn(), send: vi.fn() } as any,
    storage:          new MemoryStorage(),
    timers:           { setTimeout: () => 0, clearTimeout: () => undefined },
    tabPorts:         { openFile: vi.fn(), openUrl: vi.fn() },
    pdfLoaderFactory: vi.fn() as any,
    isVisible:        () => true,
    now:              () => new Date('2026-11-29T18:00:00.000Z'),
  });
}

const code = (id: string, text: string, extra: Partial<Artifact> = {}): Artifact => ({
  id: id as ArtifactId, kind: 'code', name: `${ id }.ts`, status: 'editing', createdAt: 1, updatedAt: 2,
  payload: { path: `${ id }.ts`, language: 'typescript', lines: [{ n: 1, text, op: 'add' }] }, ...extra,
});
const workflow = (id: string): Artifact => ({ id: id as ArtifactId, kind: 'workflow', name: 'Workflow • run', status: 'working', createdAt: 1, updatedAt: 2 });

function chat(threadId = 'thread-1') {
  const artifacts = ref<{ list: Artifact[]; activeId: ArtifactId | null }>({ list: [], activeId: null });
  const pane = services().createController('thread-1');
  const artifactOpens = ref<ArtifactOpenRequest | null>(null);
  const bridge = new ChatPaneLocalArtifactBridge({ artifacts, artifactOpens }, () => threadId, event => pane.apply(event));
  bridge.start();
  const activate = async(artifact: Artifact) => {
    artifacts.value = { list: [...artifacts.value.list.filter(a => a.id !== artifact.id), artifact], activeId: artifact.id };
    await nextTick();
  };
  return { artifacts, pane, bridge, activate };
}

describe('unsaved chat artifacts in the pane', () => {
  it('a patch the user opens shows in the pane, but a workflow run never reopens a pane the user closed', async() => {
    // risk: workflow-run and patch views lived only in the removed drawer; they must reach the pane without overriding a close.
    const { pane, activate } = chat();

    await activate(code('patch-1', 'const a = 1;'));
    expect(pane.snapshot()).toMatchObject({ open: true, item: { kind: 'artifact', artifactId: 'patch-1', title: 'patch-1.ts' } });

    pane.close();
    await activate(workflow('run-1'));
    expect(pane.snapshot()).toMatchObject({ open: false, userClosed: true, item: { kind: 'artifact', artifactId: 'run-1' } });

    await activate(code('patch-2', 'const b = 2;'));
    expect(pane.snapshot()).toMatchObject({ open: true, item: { artifactId: 'patch-2' } });
  });

  it('reopens a patch the user closed when they click Open on it again, but agent work on it never does', async() => {
    // risk: a dead Open button — the same patch keeps the same activeId, so the click must still reach the pane.
    const controller = new ChatController();
    const pane = services().createController('thread-1');
    const bridge = new ChatPaneLocalArtifactBridge(controller, () => 'thread-1', event => pane.apply(event));
    bridge.start();
    const patch = { path: 'src/x.ts', language: 'typescript', lines: [{ n: 1, text: 'const x = 1;', op: 'add' }] };
    const openPatch = async() => {
      const id = controller.openArtifact('code', { name: 'x.ts', payload: patch, status: 'editing' });
      await nextTick();
      return id;
    };

    const patchId = await openPatch();
    expect(pane.snapshot()).toMatchObject({ open: true, item: { kind: 'artifact', artifactId: patchId, title: 'x.ts' } });

    pane.close();
    expect(await openPatch()).toBe(patchId);
    expect(pane.snapshot()).toMatchObject({ open: true, userClosed: false, item: { artifactId: patchId } });
    expect(controller.artifacts.value.list).toHaveLength(1);

    // Agent-side work after the user closes again: an edit to the patch and repeated workflow-run updates.
    pane.close();
    controller.updateArtifact(patchId, { status: 'done' });
    await nextTick();
    controller.openArtifact('workflow', { name: 'Workflow • run · abc123', status: 'working' });
    await nextTick();
    controller.openArtifact('workflow', { name: 'Workflow • run · abc123', status: 'working' });
    await nextTick();
    expect(pane.snapshot()).toMatchObject({ open: false, userClosed: true });

    bridge.stop();
    controller.dispose();
  });

  it('leaves saved artifacts to the main-process route and does nothing before the chat has a thread', async() => {
    // risk: duplicate shows — saved chat/artifact_* records already arrive as pane events from main.
    const saved = chat();
    await saved.activate(code('saved-1', 'x', { persistent: true, threadId: 'thread-1' }));
    expect(saved.pane.snapshot().item).toBeNull();

    const fresh = chat('');
    await fresh.activate(code('patch-early', 'y'));
    expect(fresh.pane.snapshot().item).toBeNull();
  });

  it('renders the live unsaved artifact in the pane body and says so when it is gone, without touching the artifact store', async() => {
    // risk: a blank or stale pane — a running view must update in place, and a closed one must not spin forever.
    const { artifacts, bridge, activate } = chat();
    await activate(code('patch-1', 'first line'));
    const paneServices = services();
    const load = vi.spyOn(paneServices.artifacts, 'load');
    const body = mount(ChatPaneArtifactBody, {
      props:  { threadId: 'thread-1', artifactId: 'patch-1', services: paneServices },
      global: { provide: { [CHAT_PANE_LOCAL_ARTIFACTS_KEY as symbol]: bridge } },
    });
    await flushPromises();
    expect(body.text()).toContain('first line');

    await activate(code('patch-1', 'second line'));
    expect(body.text()).toContain('second line');

    artifacts.value = { list: [], activeId: null };
    await flushPromises();
    expect(body.text()).toContain('no longer exists');
    expect(load).not.toHaveBeenCalled();
    body.unmount();
  });
});
