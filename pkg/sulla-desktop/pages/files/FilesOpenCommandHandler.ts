// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.

import { FilesOpenDestinationRouter } from './FilesOpenDestinationRouter';

export interface FilesOpenCommandNavigation {
  fileId?: string;
  path: string;
  collectionId?: string;
  openRequestId: string;
  openKind: 'file' | 'folder';
}

export interface FilesOpenCommandTab {
  id: string;
  /** Present when an agent (rather than the human) created the tab. */
  agentOpener?: { callerId: string };
}

/** The agent whose files/open call created a tab. Set only on tabs the call creates. */
export interface FilesOpenCommandOpener {
  callerId: string;
}

export interface FilesOpenCommandReply {
  opened: boolean;
  reason?: string;
  error?: string;
  tabId?: string;
  path?: string;
  how?: string;
}

export interface FilesOpenCommandOperations {
  hasWindow(): boolean;
  openDocumentTab(file: { fileId: string; path: string; collectionId?: string }, focus: boolean, agentOpener?: FilesOpenCommandOpener): FilesOpenCommandTab | null;
  findFilesTab(): FilesOpenCommandTab | undefined;
  createFilesTab(navigation: FilesOpenCommandNavigation, agentOpener?: FilesOpenCommandOpener): FilesOpenCommandTab | null;
  updateFilesTab(tabId: string, navigation: FilesOpenCommandNavigation): void;
  ensureTabMounted(tabId: string): void;
  focusFilesTab(tabId: string): void;
  reply(requestId: string, result: FilesOpenCommandReply): void;
}

/** Creates the Files tab, mounts its host, and acknowledges creation independently of lazy page loading. */
export class FilesOpenCommandHandler {
  constructor(
    private readonly operations: FilesOpenCommandOperations,
    private readonly destinationRouter = new FilesOpenDestinationRouter(),
  ) {}

  handle(input: unknown): void {
    if (!input || typeof input !== 'object') return;
    const command = input as Record<string, unknown>;
    const requestId = typeof command.requestId === 'string' ? command.requestId : '';
    if (!requestId) return;

    if (!this.operations.hasWindow()) {
      this.replyFailure(requestId, 'Main Sulla Desktop window is not available yet.');
      return;
    }

    const path = typeof command.path === 'string' ? command.path : '';
    const kind = command.kind;
    const fileId = typeof command.fileId === 'string' ? command.fileId : '';
    const collectionId = typeof command.collectionId === 'string' ? command.collectionId : undefined;
    if (!path || (kind !== 'folder' && (kind !== 'file' || !fileId))) {
      this.operations.reply(requestId, { opened: false, error: 'The resolved Files item is incomplete.' });
      return;
    }

    const focus = command.focus !== false;
    const openedBy = typeof command.openedBy === 'string' ? command.openedBy.trim() : '';
    const agentOpener = openedBy ? { callerId: openedBy } : undefined;
    try {
      const requestedMode = command.mode === 'view' ? 'view' : 'edit';
      if (kind === 'file' && this.destinationRouter.resolve(path, requestedMode).destination === 'document-editor') {
        const tab = this.operations.openDocumentTab({ fileId, path, collectionId }, focus, agentOpener);
        if (!tab?.id) throw new Error('The document tab could not be created.');
        this.operations.ensureTabMounted(tab.id);
        this.operations.reply(requestId, { opened: true, tabId: tab.id, path, how: 'document-editor' });
        return;
      }

      const navigation: FilesOpenCommandNavigation = kind === 'folder'
        ? { path, collectionId, openRequestId: requestId, openKind: 'folder' }
        : { fileId, path, collectionId, openRequestId: requestId, openKind: 'file' };
      const candidate = this.operations.findFilesTab();
      const existing = candidate && (!candidate.agentOpener || candidate.agentOpener.callerId === openedBy) ? candidate : undefined;
      const tab = existing ?? this.operations.createFilesTab(navigation, agentOpener);
      if (!tab?.id) throw new Error('The File Manager tab could not be created.');
      if (existing) this.operations.updateFilesTab(tab.id, navigation);
      // AgentRouter keeps background tab pages unmounted until their first
      // explicit open. Mount this host without changing the active route.
      this.operations.ensureTabMounted(tab.id);
      if (focus) this.operations.focusFilesTab(tab.id);

      // Navigation stays attached to the tab, but its later File Manager
      // selection result must not hold the open call behind lazy tab startup.
      this.operations.reply(requestId, { opened: true, tabId: tab.id, path, how: 'file-manager-tab' });
    } catch (cause) {
      const details = cause instanceof Error && cause.message.trim() ? `: ${ cause.message }` : '';
      this.replyFailure(requestId, `Could not open the Files tab${ details }`);
    }
  }

  private replyFailure(requestId: string, reason: string): void {
    this.operations.reply(requestId, { opened: false, reason, error: reason });
  }
}
