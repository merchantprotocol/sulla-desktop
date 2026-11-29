// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { openWorkspaceTab } from '@pkg/composables/useBrowserTabs';
import { ChatFileOpenAction } from '@pkg/pages/chat/components/files/ChatFileOpenAction';
import { FilesOpenDestinationRouter } from '@pkg/pages/files/FilesOpenDestinationRouter';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

import type { ChatPaneIpc } from './ChatPaneIpc';
import { ChatPaneServices } from './ChatPaneServices';
import type { ChatPaneTabPorts } from './ChatPaneTabOpener';

/** Production wiring for the pane: Electron IPC, window localStorage and the app's tab routing. */
export class ChatPaneRendererServices {
  create(): ChatPaneServices {
    // TODO(S2): drop this cast once typings/electron-ipc.d.ts declares `chat-pane:show`.
    const ipc = ipcRenderer as unknown as ChatPaneIpc;
    return new ChatPaneServices({
      ipc,
      storage:          this.storage(),
      timers:           { setTimeout: (callback, ms) => window.setTimeout(callback, ms), clearTimeout: handle => window.clearTimeout(handle as number) },
      tabPorts:         this.tabPorts(ipc),
      pdfLoaderFactory: async() => {
        const { InlinePdfJsDocumentLoaderFactory } = await import('@pkg/pages/chat/components/files/inlinePdfJsRuntime');
        return new InlinePdfJsDocumentLoaderFactory().create();
      },
      isVisible: () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
    });
  }

  private storage(): Storage | null {
    try { return typeof window !== 'undefined' ? window.localStorage : null } catch { return null }
  }

  private tabPorts(ipc: ChatPaneIpc): ChatPaneTabPorts {
    const files = new ChatFileOpenAction(new FilesOpenDestinationRouter(), {
      openHtmlInEditor: request => openWorkspaceTab({ mode: 'paper', documentFile: request }),
      openInFileManager: request => openWorkspaceTab({
        mode: 'files', title: 'File Manager',
        filesNavigation: { fileId: request.fileId, path: request.path, section: 'detail', collectionId: request.collectionId, ...(request.versionId ? { versionId: request.versionId } : {}) },
      }),
    });
    return {
      openFile: reference => files.open(reference),
      // The app's own browser tab (works from both the main window and tab hosts).
      openUrl:  url => ipc.send('open-url-in-app', url),
    };
  }
}
