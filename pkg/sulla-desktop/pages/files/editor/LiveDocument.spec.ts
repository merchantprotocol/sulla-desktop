// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// risk: data loss. Edits typed while the live session is offline exist only in the local CRDT.
// Closing that editor (switching tabs) must keep them in the recovery store so the next editor for
// the same file resumes the same history; a cleanly synced close must not leave stale history.
import * as A from '@automerge/automerge';
import { describe, expect, it, vi } from 'vitest';

import { LiveDocument } from './liveDocument';
import { LiveDocumentRecoveryStore } from './LiveDocumentRecoveryStore';

import type { FilesLiveConnection, FilesLiveEvent } from '../liveTypes';
import type { FilesDataSource } from '../types';

const encode = (bytes:Uint8Array) => Buffer.from(bytes).toString('base64');
const decode = (value:string) => new Uint8Array(Buffer.from(value, 'base64'));

/** The Files service side of a live session: one Automerge peer answering sync messages. */
class FakeLivePeer {
  doc = A.from<{ text:string }>({ text: 'hello' });
  offline = false;
  private state = A.initSyncState();
  private onEvent?:(event:FilesLiveEvent)=>void;

  publishRemoteEdit(writer:{name:string;kind:string},text:string):void {
    const headsBefore=A.getHeads(this.doc);
    this.doc=A.change(this.doc,draft=>{draft.text=text});
    const headsAfter=A.getHeads(this.doc);
    const [nextState,message]=A.generateSyncMessage(this.doc,this.state);
    this.state=nextState;
    if(message)this.onEvent?.({type:'sync',message:encode(message)});
    this.onEvent?.({type:'remote-edit',writer,headsBefore,headsAfter});
  }

  source():FilesDataSource {
    return { openLive: async(_fileId:string, _onEvent:(event:FilesLiveEvent) => void):Promise<FilesLiveConnection> => {
      this.onEvent=_onEvent;
      this.state = A.initSyncState();
      return {
        join:  { peerId: 'peer-1', editable: true, versionId: 'v1', lineage: A.getHistory(this.doc)[0].change.hash },
        close: async() => undefined,
        sync:  async(message:string) => {
          if (this.offline) throw new Error('offline');
          [this.doc, this.state] = A.receiveSyncMessage(this.doc, this.state, decode(message));
          const [state, reply] = A.generateSyncMessage(this.doc, this.state);

          this.state = state;
          return { message: reply ? encode(reply) : null };
        },
      };
    } } as unknown as FilesDataSource;
  }
}

const open = (peer:FakeLivePeer, store:LiveDocumentRecoveryStore, statuses:string[] = []) => new LiveDocument(peer.source(), 'file-1', () => undefined, status => statuses.push(status), () => undefined, store);

describe('LiveDocument recovery', () => {
  // risk: data accuracy — a remote writer banner must identify the exact before/after live text.
  it('delivers a synced remote writer event with its document heads', async() => {
    const peer=new FakeLivePeer();
    const remoteEdits:Array<{writer:{name:string;kind:string};before:string;after:string}> = [];
    const document=new LiveDocument(peer.source(),'file-remote',()=>undefined,()=>undefined,()=>undefined,new LiveDocumentRecoveryStore(),undefined,undefined,change=>remoteEdits.push(change));

    await document.start();
    peer.publishRemoteEdit({name:'agent-remote',kind:'agent'},'remote replacement');

    expect(remoteEdits).toEqual([{writer:{name:'agent-remote',kind:'agent'},before:'hello',after:'remote replacement'}]);
    await document.close();
  });

  it('keeps offline edits for the next editor of the same file, in the injected store only', async() => {
    const peer = new FakeLivePeer();
    const store = new LiveDocumentRecoveryStore();
    const statuses:string[] = [];
    const first = open(peer, store, statuses);

    await first.start();
    expect(first.ytext.toString()).toBe('hello');
    peer.offline = true;
    first.edit('hello offline');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(statuses.at(-1)).toBe('offline');
    await first.close();

    expect(store.has('file-1')).toBe(true);
    expect(open(peer, store).ytext.toString()).toBe('hello offline');
    expect(open(peer, new LiveDocumentRecoveryStore()).ytext.toString()).toBe('');
    expect(peer.doc.text).toBe('hello');
  });

  it('drops saved history after a close that synced everything to the service', async() => {
    const peer = new FakeLivePeer();
    const store = new LiveDocumentRecoveryStore();
    const doc = open(peer, store);

    await doc.start();
    doc.edit('hello synced');
    await doc.close();

    expect(store.has('file-1')).toBe(false);
    expect(peer.doc.text).toBe('hello synced');
  });

  // Story: Closing a LiveDocument during a hanging openLive() or initial sync cancels its 5s ready deadline, skips pump(), deduplicates close(), and closes any late-arriving connection
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N4, N8)
  // Catches: rapid navigation leaking 5s readyDeadline timers, stalling close() on uninitialized pump(), or leaving an orphaned late-resolved live connection open
  it('cancels ready deadline immediately, skips pump when uninitialized, deduplicates close(), and closes late openLive connections', async() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let resolveOpen!: (conn: FilesLiveConnection) => void;
      const openPromise = new Promise<FilesLiveConnection>(resolve => { resolveOpen = resolve });
      const lateClose = vi.fn(async() => undefined);
      const syncSpy = vi.fn(async() => ({ message: null }));

      const source = {
        openLive: vi.fn(() => openPromise),
      } as unknown as FilesDataSource;

      const statuses: string[] = [];
      const store = new LiveDocumentRecoveryStore();
      const doc = new LiveDocument(source, 'file-hang', () => undefined, s => statuses.push(s), () => undefined, store);

      const startPromise = doc.start();
      expect(doc.isInitialized).toBe(false);
      expect(doc.isClosed).toBe(false);

      // Call close() twice concurrently while openLive() is still hanging (performClose runs only once and does not stall).
      const performCloseSpy = vi.spyOn(doc as any, 'performClose');
      await Promise.all([doc.close(), doc.close()]);
      expect(performCloseSpy).toHaveBeenCalledTimes(1);

      expect(doc.isClosed).toBe(true);
      expect(syncSpy).not.toHaveBeenCalled();
      expect(store.has('file-hang')).toBe(false);

      // Late openLive() resolution must immediately close the orphaned connection without pumping, letting start() exit cleanly.
      resolveOpen({
        join:  { peerId: 'peer-late', editable: true, versionId: 'v1', lineage: '' },
        close: lateClose,
        sync:  syncSpy,
      });
      await startPromise;

      expect(lateClose).toHaveBeenCalledTimes(1);
      expect(syncSpy).not.toHaveBeenCalled();

      // Closing while waiting on the 5s initial-sync readyDeadline cancels the deadline immediately and resolves start() without rejecting.
      const peer2 = {
        openLive: vi.fn(async() => ({
          join:  { peerId: 'peer-2', editable: true, versionId: 'v1', lineage: '' },
          close: vi.fn(async() => undefined),
          sync:  vi.fn(async() => ({ message: null })),
        })),
      } as unknown as FilesDataSource;
      const doc2 = new LiveDocument(peer2, 'file-deadline', () => undefined, () => undefined, () => undefined, store);
      const start2 = doc2.start();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await doc2.close();
      await expect(start2).resolves.toBeUndefined();
      // Advancing past 5s readyDeadline must not trigger any timeout error or reconnect timer.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(peer2.openLive).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
