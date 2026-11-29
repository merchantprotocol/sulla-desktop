// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatPaneTestDesk } from './ChatPaneTestDesk';
import { InMemoryChatArtifactStore } from './InMemoryChatArtifactStore';
import { ChatArtifactPaneRouterPresenter } from '../../../services/ChatArtifactPanePresenter';
import { ChatArtifactService } from '../../../services/ChatArtifactService';

const broadcast = vi.hoisted(() => ({ sent: [] as { channel: string; payload: any }[] }));

vi.mock('electron', () => ({
  webContents: { getAllWebContents: () => [{ isDestroyed: () => false, send: (channel: string, payload: unknown) => broadcast.sent.push({ channel, payload }) }] },
}));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

describe('chat/artifact_* tools present in the chat pane', () => {
  let desk: ChatPaneTestDesk;
  let service: ChatArtifactService;

  beforeEach(() => {
    broadcast.sent = [];
    desk = new ChatPaneTestDesk();
    service = new ChatArtifactService(new InMemoryChatArtifactStore() as any, null, null, new ChatArtifactPaneRouterPresenter(async() => desk.router));
  });

  it('artifact_create shows the new artifact in its chat pane and still broadcasts chat-artifacts:changed', async() => {
    // risk: compatibility — existing artifact tools must land in the pane without breaking the changed event.
    const chat = desk.openChat('tab-1', 'thread-1');
    const { artifact } = await service.create('thread-1', { name: 'Plan', content: '# plan' });
    await settle();

    expect(chat.sent.map(entry => entry.payload)).toEqual([expect.objectContaining({ threadId: 'thread-1', origin: 'agent', item: { kind: 'artifact', artifactId: artifact.id, title: 'Plan' } })]);
    expect(broadcast.sent).toEqual([{ channel: 'chat-artifacts:changed', payload: { threadId: 'thread-1', artifact: expect.objectContaining({ id: artifact.id }), focus: true } }]);
    desk.expectNothingActivated(expect);
  });

  it('only focusing operations show the pane: focus:false, plain updates and close do not', async() => {
    // risk: user control — background edits must not push the artifact back into the pane.
    const chat = desk.openChat('tab-1', 'thread-1');
    await service.create('thread-1', { name: 'Quiet', content: 'a', focus: false });
    await service.update('thread-1', 'Quiet', { content: 'b' });
    await service.close('thread-1', 'Quiet');
    await settle();
    expect(chat.sent).toEqual([]);

    await service.reopen('thread-1', 'Quiet');
    await service.update('thread-1', 'Quiet', { content: 'c', focus: true });
    await settle();
    // reopen and the focused update both show it; the second is coalesced as the same item.
    expect(chat.sent).toHaveLength(1);
    desk.clock += 5_000;
    await service.focus('thread-1', 'Quiet');
    await settle();
    expect(chat.sent).toHaveLength(2);
  });

  it('never pushes a hidden worker\'s artifact into its parent chat', async() => {
    // risk: isolation — artifacts are thread-scoped; the root chat must not receive a child's artifact.
    const root = desk.openChat('tab-root', 'thread-root');
    desk.delegate('thread-worker', 'thread-root');
    await service.create('thread-worker', { name: 'Notes', content: 'x' });
    await settle();
    expect(root.sent).toEqual([]);
  });
});
