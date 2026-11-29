// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatPaneTestDesk } from './ChatPaneTestDesk';
import { InMemoryChatArtifactStore } from './InMemoryChatArtifactStore';
import { ChatArtifactService } from '../../../services/ChatArtifactService';
import { ChatPaneShowService } from '../../../services/ChatPaneShowService';
import { ShowInPaneWorker } from '../../../tools/chat/show_in_pane';

vi.mock('electron', () => ({ webContents: { getAllWebContents: () => [] } }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));

class Harness {
  readonly desk = new ChatPaneTestDesk();
  readonly store = new InMemoryChatArtifactStore();
  readonly artifacts = new ChatArtifactService(this.store as any, null, null, { present: vi.fn(async() => ({ status: 'rejected', reason: 'invalid-item', message: 'unused' }) as any) });

  readonly worker = new ShowInPaneWorker(new ChatPaneShowService(async() => this.desk.router, async() => this.artifacts));

  async call(threadId: string, input: Record<string, unknown>, executionThreadId?: string) {
    const worker = this.worker as any;
    worker.state = { metadata: { threadId } };
    worker.executionContext = executionThreadId ? { thread_id: executionThreadId } : undefined;
    const response = await worker._validatedCall(input);
    return { ok: response.successBoolean as boolean, body: JSON.parse(response.responseString) };
  }
}

describe('chat/show_in_pane', () => {
  let h: Harness;
  beforeEach(() => { h = new Harness() });

  it('shows an https page in the caller\'s root chat pane', async() => {
    // risk: routing — a hidden worker's URL lands in its root chat as a url item.
    const root = h.desk.openChat('tab-root', 'thread-root');
    h.desk.delegate('thread-worker', 'thread-root');

    const result = await h.call('thread-worker', { url: 'https://example.com/report', title: 'Report' });

    expect(result).toMatchObject({ ok: true, body: { shown: true, status: 'shown' } });
    expect(root.sent.map(entry => entry.payload.item)).toEqual([{ kind: 'url', url: 'https://example.com/report', title: 'Report' }]);
    h.desk.expectNothingActivated(expect);
  });

  it.each([
    ['both', { url: 'https://example.com', artifactId: 'artifact-1' }],
    ['neither', {}],
    ['empty strings', { url: '', artifactId: '  ' }],
  ])('rejects %s of url and artifactId without sending anything', async(_label, input) => {
    // risk: input validation — exactly one target is required.
    h.desk.openChat('tab-root', 'thread-root');
    const result = await h.call('thread-root', input);
    expect(result).toMatchObject({ ok: false, body: { status: 'rejected', reason: 'invalid-request' } });
    expect(h.desk.allEvents()).toEqual([]);
  });

  it.each([
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'ftp://example.com/file',
    'chrome://settings',
    'https://user:pass@example.com/',
    'https://token@example.com/',
    '/relative/path',
  ])('rejects %s', async(url) => {
    // risk: security — only plain http(s) pages without embedded credentials may reach the pane.
    h.desk.openChat('tab-root', 'thread-root');
    const result = await h.call('thread-root', { url });
    expect(result.ok).toBe(false);
    expect(result.body.status).toBe('rejected');
    expect(result.body.reason).toBe('invalid-url');
    expect(JSON.stringify(result.body)).not.toContain('pass@');
    expect(h.desk.allEvents()).toEqual([]);
  });

  it('shows an artifact that belongs to the chat with its canonical id and name', async() => {
    // risk: data accuracy — the pane must receive the real artifact id even when the agent passes the name.
    const root = h.desk.openChat('tab-root', 'thread-root');
    const plan = await h.store.create({ threadId: 'thread-root', name: 'Plan', kind: 'markdown', content: '# plan', status: 'working' });

    const result = await h.call('thread-root', { artifactId: 'Plan' });

    expect(result).toMatchObject({ ok: true, body: { status: 'shown' } });
    expect(root.sent.map(entry => entry.payload.item)).toEqual([{ kind: 'artifact', artifactId: plan.id, title: 'Plan' }]);
  });

  it('rejects an artifact from another thread and sends nothing', async() => {
    // risk: tenant/chat isolation — one chat's artifact id must not be shown in another chat's pane.
    const root = h.desk.openChat('tab-root', 'thread-root');
    const other = h.desk.openChat('tab-other', 'thread-other');
    const secret = await h.store.create({ threadId: 'thread-other', name: 'Secret plan', kind: 'markdown', content: 'x', status: 'working' });

    const result = await h.call('thread-root', { artifactId: secret.id });

    expect(result).toMatchObject({ ok: false, body: { status: 'rejected', reason: 'artifact-other-chat' } });
    expect(root.sent).toEqual([]);
    expect(other.sent).toEqual([]);
  });

  it('rejects a hidden worker\'s own artifact rather than pushing it into the root chat', async() => {
    // risk: isolation — the root chat cannot load a child thread's artifact, so it must not be shown there.
    const root = h.desk.openChat('tab-root', 'thread-root');
    h.desk.delegate('thread-worker', 'thread-root');
    const own = await h.store.create({ threadId: 'thread-worker', name: 'Notes', kind: 'markdown', content: 'x', status: 'working' });

    const result = await h.call('thread-worker', { artifactId: own.id });

    expect(result.body).toMatchObject({ status: 'rejected', reason: 'artifact-other-chat' });
    expect(root.sent).toEqual([]);
  });

  it('refuses a call whose execution identity names a different thread', async() => {
    // risk: trust — a container execution bound to another thread cannot borrow this chat's pane.
    const root = h.desk.openChat('tab-root', 'thread-root');
    const result = await h.call('thread-root', { url: 'https://example.com' }, 'thread-elsewhere');
    expect(result.body).toMatchObject({ status: 'rejected', reason: 'thread-mismatch' });
    expect(root.sent).toEqual([]);
  });

  it('reports recorded_not_visible when the chat is not open, opening nothing', async() => {
    // risk: focus — no window or tab is created for a chat that isn't on screen.
    h.desk.delegate('thread-worker', 'thread-root');
    const result = await h.call('thread-worker', { url: 'https://example.com' });
    expect(result).toMatchObject({ ok: true, body: { shown: false, status: 'recorded_not_visible' } });
    expect(h.desk.allEvents()).toEqual([]);
    h.desk.expectNothingActivated(expect);
  });
});
