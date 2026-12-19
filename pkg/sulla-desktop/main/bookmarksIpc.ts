// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// bookmarksIpc.ts — Electron IPC bridge for the app's Bookmarks pane.
//
//   bookmarks:list         → every bookmark/folder row (renderer builds the tree)
//   bookmarks:create       → add a bookmark or folder; favicon captured async
//   bookmarks:update       → rename / re-point a bookmark
//   bookmarks:delete       → remove a bookmark, or a folder and its contents
//   bookmarks:move           → reparent / reorder
//   bookmarks:reorder-pinned → reorder pinned start-page pills
//   bookmarks:docker-links   → live links for running containers' open ports
//
// Mutations go through bookmarkService, the same write path chrome.bookmarks
// uses, so both surfaces stay in sync and emit the same events.

import type { IpcController, IpcRegistrar } from './ipc/IpcController';

export { fetchFaviconDataUrl } from '@pkg/main/bookmarks/bookmarkService';

/** The bookmarkService surface this controller uses. */
export interface BookmarksIpcService {
  list(): Promise<unknown>;
  create(input: {
    kind:            'folder' | 'bookmark';
    title?:          string;
    url?:            string;
    parentId:        string | null;
    tabId?:          string;
    pinned?:         boolean;
    pinnedPosition?: number | null;
  }): Promise<unknown>;
  update(id: string, input: {
    title?:          string;
    url?:            string;
    pinned?:         boolean;
    pinnedPosition?: number | null;
  }): Promise<unknown>;
  remove(id: string, opts: { recursive: boolean }): Promise<unknown>;
  move(id: string, parentId: string | null, index: number): Promise<unknown>;
  reorderPinned(ids: string[]): Promise<unknown>;
}

export interface BookmarksIpcDependencies {
  bookmarks: BookmarksIpcService;
  /** Wires artifact bookmark sync before channels exist (old init order). */
  configureArtifactSync(): void;
  listDockerLinks(): Promise<unknown>;
  /** True when the sender is a Desktop app window (not a web page). */
  isAppWindow(sender: Electron.WebContents): boolean;
}

/** bookmarks:* — only Desktop app frames may manage bookmarks. */
export class BookmarksIpcController implements IpcController {
  constructor(private readonly ipc: IpcRegistrar, private readonly deps: BookmarksIpcDependencies) {}

  trusted(event: Electron.IpcMainInvokeEvent): void {
    if (!this.deps.isAppWindow(event.sender) || event.senderFrame !== event.sender.mainFrame ||
        !/^(file:|app:)/.test(event.senderFrame?.url || '')) {
      throw new Error('Only the Desktop application can manage bookmarks.');
    }
  }

  private parsePinFields(input: Record<string, unknown> | null | undefined): { pinned?: boolean; pinnedPosition?: number | null } {
    const pinned = input?.pinned;
    if (pinned !== undefined && typeof pinned !== 'boolean') {
      throw new Error('pinned must be a boolean.');
    }
    const pinnedPosition = input?.pinnedPosition;
    if (pinnedPosition !== undefined && pinnedPosition !== null && (typeof pinnedPosition !== 'number' || !Number.isFinite(pinnedPosition))) {
      throw new Error('pinnedPosition must be a finite number.');
    }

    return {
      ...(pinned !== undefined ? { pinned } : {}),
      ...(pinnedPosition !== undefined ? { pinnedPosition } : {}),
    };
  }

  register(): void {
    const { bookmarks } = this.deps;
    this.deps.configureArtifactSync();

    this.ipc.handle('bookmarks:list', async(event) => {
      this.trusted(event);

      return bookmarks.list();
    });

    this.ipc.handle('bookmarks:create', async(event, input) => {
      this.trusted(event);
      const kind = input?.kind === 'folder' ? 'folder' : 'bookmark';
      const pinFields = this.parsePinFields(input);
      if (kind === 'folder' && (pinFields.pinned === true || (pinFields.pinnedPosition !== undefined && pinFields.pinnedPosition !== null))) {
        throw new Error('Folders cannot be pinned to the start page.');
      }

      return bookmarks.create({
        kind,
        title:    input?.title,
        url:      input?.url,
        parentId: input?.parentId ?? null,
        tabId:    typeof input?.tabId === 'string' ? input.tabId : undefined,
        ...pinFields,
      });
    });

    this.ipc.handle('bookmarks:update', async(event, id, input) => {
      this.trusted(event);
      const pinFields = this.parsePinFields(input);

      return bookmarks.update(id, {
        title: input?.title,
        url:   input?.url,
        ...pinFields,
      });
    });

    this.ipc.handle('bookmarks:delete', async(event, id) => {
      this.trusted(event);

      return bookmarks.remove(id, { recursive: true });
    });

    this.ipc.handle('bookmarks:move', async(event, id, parentId, index) => {
      this.trusted(event);
      await bookmarks.move(id, parentId ?? null, Number(index));
    });

    this.ipc.handle('bookmarks:reorder-pinned', async(event, ids) => {
      this.trusted(event);
      if (!Array.isArray(ids)) throw new Error('Pinned bookmark ids must be an array.');
      await bookmarks.reorderPinned(ids);
    });

    // Live, read-only "Docker" section: running containers with open ports.
    this.ipc.handle('bookmarks:docker-links', async(event) => {
      this.trusted(event);

      return this.deps.listDockerLinks();
    });
  }
}
