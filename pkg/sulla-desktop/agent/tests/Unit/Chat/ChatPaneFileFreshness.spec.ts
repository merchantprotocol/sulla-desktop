// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { ChatPaneAddress } from '@pkg/pages/chat/services/pane/ChatPaneAddress';
import { ChatPaneFileLoader } from '@pkg/pages/chat/services/pane/ChatPaneFileLoader';
import { ChatPaneFileWatcher, type ChatPaneTimers } from '@pkg/pages/chat/services/pane/ChatPaneFileWatcher';
import { ChatPaneTabOpener } from '@pkg/pages/chat/services/pane/ChatPaneTabOpener';

/** In-memory Files service behind the same IPC channels the pane uses. */
class FakeFilesIpc {
  readonly calls: { channel: string; input: any }[] = [];
  versions = new Map<string, string>([['file-1', 'v1']]);
  deleted = new Set<string>();
  readonly sent: { channel: string; args: unknown[] }[] = [];

  async invoke(channel: string, input: any): Promise<any> {
    this.calls.push({ channel, input });
    if (channel === 'sulla-files:metadata') {
      if (!this.versions.has(input.fileId)) throw new Error('Files request failed (404)');
      return { id: input.fileId, path: 'Projects/demo/Playbook.html', collection_id: 'collection-1', current_version_id: this.versions.get(input.fileId), deleted_at: this.deleted.has(input.fileId) ? '2026-11-29T00:00:00Z' : null };
    }
    if (channel === 'sulla-files:preview-read') {
      if (this.deleted.has(input.fileId)) return { state: 'deleted', document: { id: input.fileId, path: 'Projects/demo/Playbook.html', name: 'Playbook.html', mime: 'text/html', size: 10 } };
      if (input.fileId === 'secret') return { state: 'unavailable', reason: 'not-available' };
      if (input.fileId === 'recording') return { state: 'ready', kind: 'audio', document: { id: 'recording', path: 'a.wav', name: 'a.wav', mime: 'audio/wav', size: 88200, currentVersionId: 'v1' }, content: '', truncated: false };
      if (input.fileId === 'empty') return { state: 'ready', kind: 'markdown', document: { id: 'empty', path: 'a.md', name: 'a.md', mime: 'text/markdown', size: 0, currentVersionId: 'v1' }, content: '', truncated: false };
      return { state: 'ready', kind: 'html', document: { id: input.fileId, path: 'Projects/demo/Playbook.html', name: 'Playbook.html', mime: 'text/html', size: 10, currentVersionId: this.versions.get(input.fileId) }, content: `<h1>${ this.versions.get(input.fileId) }</h1>`, truncated: false };
    }
    if (channel === 'files-ui:media-url') return `sulla-files-media://content/${ input.fileId }`;
    if (channel === 'files:preview:open') return { token: 'grant-token', url: 'sulla-files-preview://grant/' };
    if (channel === 'files:preview:revoke') return undefined;
    throw new Error(`unexpected channel ${ channel }`);
  }

  send(channel: string, ...args: unknown[]): void { this.sent.push({ channel, args }) }
  on(): void {}
  removeListener(): void {}
}

/** Files IPC whose metadata replies are held until the test releases them (a slow Files service). */
class SlowFilesIpc extends FakeFilesIpc {
  private readonly held: (() => void)[] = [];
  override async invoke(channel: string, input: any): Promise<any> {
    if (channel !== 'sulla-files:metadata') return super.invoke(channel, input);
    await new Promise<void>(resolve => this.held.push(resolve));
    return super.invoke(channel, input);
  }
  async releaseAll(): Promise<void> {
    for (const resolve of this.held.splice(0)) resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

class ManualTimers implements ChatPaneTimers {
  private next = 1;
  readonly pending = new Map<number, { callback: () => void; ms: number }>();
  setTimeout(callback: () => void, ms: number): number { const id = this.next++; this.pending.set(id, { callback, ms }); return id }
  clearTimeout(handle: unknown): void { this.pending.delete(handle as number) }
  async fire(): Promise<void> {
    const entries = [...this.pending.entries()];
    this.pending.clear();
    for (const [, entry] of entries) entry.callback();
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

describe('chat pane file freshness', () => {
  it('re-reads only when the Files version changes, and stops after the pane closes', async() => {
    // risk: data accuracy — the pane showing a stale copy, or refreshing in a loop
    const ipc = new FakeFilesIpc();
    const timers = new ManualTimers();
    const watcher = new ChatPaneFileWatcher(ipc, timers, () => true, { intervalMs: 1000 });
    const changes: string[] = [];
    watcher.watch('file-1', 'v1', version => changes.push(version));

    await timers.fire();
    expect(changes).toEqual([]);

    ipc.versions.set('file-1', 'v2');
    await timers.fire();
    await timers.fire();
    expect(changes).toEqual(['v2']);

    const loader = new ChatPaneFileLoader(ipc, async() => undefined);
    const reloaded = await loader.load('file-1', 'pane-req-1');
    expect(reloaded.view).toMatchObject({ status: 'ready', document: { versionId: 'v2' }, body: { kind: 'html', source: '<h1>v2</h1>' } });

    watcher.stop();
    ipc.versions.set('file-1', 'v3');
    await timers.fire();
    expect(changes).toEqual(['v2']);
    expect(timers.pending.size).toBe(0);
  });

  it('a restart or unmount during an in-flight metadata read never leaves a second polling loop', async() => {
    // risk: data accuracy / background load — duplicate pollers after a slow refresh restarts the watcher
    const ipc = new SlowFilesIpc();
    const timers = new ManualTimers();
    const watcher = new ChatPaneFileWatcher(ipc, timers, () => true, { intervalMs: 1000 });
    const stale: string[] = [];
    watcher.watch('file-1', 'v1', version => stale.push(version));
    await timers.fire(); // first tick is now awaiting the slow metadata reply
    expect(timers.pending.size).toBe(0);

    // The pane's refresh finishes and re-enters watch() while that reply is still in flight.
    const fresh: string[] = [];
    watcher.watch('file-1', 'v2', version => fresh.push(version));
    expect(timers.pending.size).toBe(1);
    ipc.versions.set('file-1', 'v2');
    await ipc.releaseAll();
    expect(stale).toEqual([]);
    expect(timers.pending.size).toBe(1);

    // Unmount while the new generation's read is in flight: nothing reschedules afterwards.
    await timers.fire();
    watcher.stop();
    ipc.versions.set('file-1', 'v3');
    await ipc.releaseAll();
    expect(fresh).toEqual([]);
    expect(timers.pending.size).toBe(0);
  });

  it('does not poll Files while the window is hidden', async() => {
    // risk: needless background traffic against the Files service
    const ipc = new FakeFilesIpc();
    const timers = new ManualTimers();
    let visible = false;
    const watcher = new ChatPaneFileWatcher(ipc, timers, () => visible, { intervalMs: 1000 });
    watcher.watch('file-1', 'v1', () => undefined);
    await timers.fire();
    await timers.fire();
    expect(ipc.calls.filter(call => call.channel === 'sulla-files:metadata')).toHaveLength(0);
    visible = true;
    await timers.fire();
    expect(ipc.calls.filter(call => call.channel === 'sulla-files:metadata')).toHaveLength(1);
    watcher.stop();
  });

  it('Open in tab resolves the current version at click time, not the version the pane loaded', async() => {
    // risk: data accuracy — Open in tab showing a stale copy
    const ipc = new FakeFilesIpc();
    const opened: any[] = [];
    const opener = new ChatPaneTabOpener(ipc, { openFile: reference => { opened.push(reference) }, openUrl: () => undefined });
    const loader = new ChatPaneFileLoader(ipc, async() => undefined);
    const shown = await loader.load('file-1', 'pane-req-2');
    expect(shown.view).toMatchObject({ document: { versionId: 'v1' } });

    ipc.versions.set('file-1', 'v7');
    expect(await opener.openFile('file-1')).toBe(true);
    expect(opened).toEqual([{ fileId: 'file-1', path: 'Projects/demo/Playbook.html', collectionId: 'collection-1', versionId: 'v7' }]);

    ipc.deleted.add('file-1');
    expect(await opener.openFile('file-1')).toBe(false);
    expect(opened).toHaveLength(1);
  });

  it('turns deleted, forbidden and empty files into visible notices, never a blank pane, and still plays media', async() => {
    // risk: permission — unavailable files must not render, and must say why
    const ipc = new FakeFilesIpc();
    const loader = new ChatPaneFileLoader(ipc, async() => undefined);
    ipc.deleted.add('file-1');
    expect((await loader.load('file-1', 'r1')).view).toMatchObject({ status: 'notice', reason: 'deleted' });
    expect((await loader.load('secret', 'r2')).view).toMatchObject({ status: 'notice', reason: 'forbidden' });
    expect((await loader.load('empty', 'r3')).view).toMatchObject({ status: 'notice', reason: 'empty' });
    // Media previews carry no bytes over IPC (they stream from the Files media URL); they are not "empty".
    expect((await loader.load('recording', 'r4')).view).toMatchObject({ status: 'ready', body: { kind: 'media', mediaType: 'audio', source: 'sulla-files-media://content/recording' } });
  });

  it('strips credentials from pane URLs and keeps query strings out of the display form', async() => {
    // risk: secrets in URLs shown in the pane header or handed to a tab
    const address = new ChatPaneAddress();
    expect(address.normalize('https://user:hunter2@example.com/a?token=abc')).toBe('https://example.com/a?token=abc');
    expect(address.display('https://user:hunter2@example.com/a?token=abc')).toBe('https://example.com/a?…');
    expect(address.normalize('javascript:alert(1)')).toBeNull();
    expect(address.normalize('file:///etc/passwd')).toBeNull();
    expect(address.normalize('example.com')).toBe('https://example.com/');

    const ipc = new FakeFilesIpc();
    const urls: string[] = [];
    const opener = new ChatPaneTabOpener(ipc, { openFile: () => undefined, openUrl: url => { urls.push(url) } });
    await opener.openUrl('https://user:hunter2@example.com/a');
    expect(urls).toEqual(['https://example.com/a']);
  });
});
