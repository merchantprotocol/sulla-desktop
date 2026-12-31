// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { FilesDataSource } from '../types';
import type { EditorCollaboration } from './codeMirror';
import { LiveDocument } from './liveDocument';

export type LiveConnectionState = 'live' | 'syncing' | 'offline';
export type LivePeer = { id: string; name: string; kind: string };
export type LiveRemoteEdit = { writer:{name:string;kind:string}; before:string; after:string };

export interface LiveDocumentSessionHost {
  getGeneration(): number;
  getContent(): string;
  getSavedContent(): string;
  isSaving(): boolean;
  hasPendingSave(): boolean;
  hasLocalEditsBeforeLive(): boolean;
  hasConflict(): boolean;
  clearPendingHttpSave(): void;
  setContent(value: string): void;
  setSavedContent(value: string): void;
  setLiveBinding(binding: EditorCollaboration | null): void;
  setLiveState(state: LiveConnectionState | null): void;
  setPeers(peers: LivePeer[]): void;
  setRemoteEdit(edit: LiveRemoteEdit | null): void;
  setRecoveryDrafts(drafts: readonly string[]): void;
  setEditingBlocked(blocked: boolean): void;
}

export type LiveDocumentFactory = (
  source: FilesDataSource,
  fileId: string,
  text: (value: string) => void,
  status: (value: LiveConnectionState) => void,
  presence: (peers: LivePeer[]) => void,
  recovered: (drafts: readonly string[]) => void,
  editingBlocked: (blocked: boolean) => void,
  remoteEdit: (change: LiveRemoteEdit) => void,
) => LiveDocument;

/**
 * Owns the pending-vs-active LiveDocument lifecycle for a single DocumentEditorShell instance.
 *
 * Keeps connecting sessions separate from the active session so edits and Cmd+S saves fall
 * through to HTTP while openLive() is pending, then reconciles unsaved local edits into the
 * CRDT (without clobbering LiveDocumentRecoveryStore offline drafts when clean) before exposing
 * the live Yjs binding to the editor.
 */
export class LiveDocumentSessionController {
  private active?: LiveDocument;
  private activeGeneration = -1;
  private activeFileId = '';
  private pending?: LiveDocument;
  private pendingGeneration = -1;
  private pendingFileId = '';
  private bindingExposed = false;

  constructor(
    private readonly host: LiveDocumentSessionHost,
    private readonly factory: LiveDocumentFactory = (
      source,
      fileId,
      text,
      status,
      presence,
      recovered,
      editingBlocked,
      remoteEdit,
    ) => new LiveDocument(source, fileId, text, status, presence, undefined, recovered, editingBlocked, remoteEdit),
  ) {}

  get isActive(): boolean {
    return Boolean(this.active);
  }

  get isPending(): boolean {
    return Boolean(this.pending);
  }

  edit(text: string): boolean {
    if (!this.active) return false;
    this.active.edit(text);
    return true;
  }

  async connect(source: FilesDataSource, fileId: string, generation: number): Promise<void> {
    if (!source.openLive) return;
    if (generation !== this.host.getGeneration()) return;

    if (
      (this.active && this.activeGeneration === generation && this.activeFileId === fileId) ||
      (this.pending && this.pendingGeneration === generation && this.pendingFileId === fileId)
    ) {
      return;
    }

    if (this.active || this.pending) {
      await this.closeAll();
      if (generation !== this.host.getGeneration()) return;
    }

    const buffered: {
      status: LiveConnectionState;
      peers: LivePeer[];
      recoveryDrafts: readonly string[];
      editingBlocked: boolean;
      remoteEdit: LiveRemoteEdit | null;
    } = {
      status: 'syncing',
      peers: [],
      recoveryDrafts: [],
      editingBlocked: false,
      remoteEdit: null,
    };

    const session = this.factory(
      source,
      fileId,
      value => {
        if (generation !== this.host.getGeneration() || this.active !== session) return;
        const wasClean = this.host.getContent() === this.host.getSavedContent();
        this.host.setContent(value);
        if (wasClean && (buffered.status === 'live' || !this.bindingExposed)) {
          this.host.setSavedContent(value);
        }
      },
      value => {
        if (generation !== this.host.getGeneration()) return;
        buffered.status = value;
        if (this.active !== session) return;
        this.host.setLiveState(value);
        if (value === 'live' && !this.host.isSaving() && !this.host.hasConflict()) {
          this.host.setSavedContent(this.host.getContent());
        }
      },
      value => {
        if (generation !== this.host.getGeneration()) return;
        buffered.peers = value;
        if (this.active !== session) return;
        this.host.setPeers(value);
      },
      drafts => {
        if (generation !== this.host.getGeneration()) return;
        buffered.recoveryDrafts = drafts;
        if (this.active !== session) return;
        this.host.setRecoveryDrafts(drafts);
      },
      blocked => {
        if (generation !== this.host.getGeneration()) return;
        buffered.editingBlocked = blocked;
        if (this.active !== session) return;
        this.host.setEditingBlocked(blocked);
      },
      change => {
        if (generation !== this.host.getGeneration()) return;
        buffered.remoteEdit = change;
        if (this.active !== session) return;
        this.host.setRemoteEdit(change);
      },
    );

    this.pending = session;
    this.pendingGeneration = generation;
    this.pendingFileId = fileId;

    try {
      await session.start();
    } catch {
      if (this.pending === session) {
        this.clearPending();
      }
      await session.close().catch(() => undefined);
      return;
    }

    if (
      generation !== this.host.getGeneration() ||
      this.pending !== session ||
      !session.isInitialized ||
      session.isClosed
    ) {
      if (this.pending === session) {
        this.clearPending();
      }
      await session.close().catch(() => undefined);
      return;
    }

    const localContent = this.host.getContent();
    const savedContent = this.host.getSavedContent();
    const hasUnsavedLocalEdits = localContent !== savedContent || this.host.isSaving() || this.host.hasPendingSave();
    const hasLocalEdits = hasUnsavedLocalEdits || this.host.hasLocalEditsBeforeLive();
    const crdtText = session.ytext.toString();

    if (hasLocalEdits) {
      this.host.clearPendingHttpSave();
      if (crdtText !== localContent) {
        session.edit(localContent);
      }
    } else {
      const wasClean = localContent === savedContent;
      if (crdtText !== localContent) {
        this.host.setContent(crdtText);
      }
      if (wasClean && buffered.status === 'live') {
        this.host.setSavedContent(crdtText);
      }
    }

    this.clearPending();
    this.active = session;
    this.activeGeneration = generation;
    this.activeFileId = fileId;

    this.host.setRecoveryDrafts(buffered.recoveryDrafts);
    this.host.setEditingBlocked(buffered.editingBlocked);
    this.host.setRemoteEdit(buffered.remoteEdit);
    this.host.setPeers(buffered.peers);
    this.host.setLiveState(buffered.status);
    if (buffered.status === 'live' && !this.host.isSaving() && !this.host.hasConflict() && !hasUnsavedLocalEdits) {
      this.host.setSavedContent(this.host.getContent());
    }
    this.bindingExposed = true;
    this.host.setLiveBinding({ ytext: session.ytext, undoManager: session.undoManager });
  }

  async closeAll(): Promise<void> {
    const prevActive = this.active;
    const prevPending = this.pending;

    this.active = undefined;
    this.activeGeneration = -1;
    this.activeFileId = '';
    this.clearPending();
    this.bindingExposed = false;

    this.host.setLiveBinding(null);
    this.host.setLiveState(null);
    this.host.setPeers([]);
    this.host.setRecoveryDrafts([]);
    this.host.setRemoteEdit(null);
    this.host.setEditingBlocked(false);

    await Promise.all([
      prevActive?.close().catch(() => undefined),
      prevPending?.close().catch(() => undefined),
    ]);
  }

  private clearPending(): void {
    this.pending = undefined;
    this.pendingGeneration = -1;
    this.pendingFileId = '';
  }
}
