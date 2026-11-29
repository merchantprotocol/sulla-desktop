// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatPaneEventSource } from './ChatPaneShowListener';

/**
 * The narrow renderer IPC port the pane services use. Electron's typed
 * ipcRenderer satisfies it at runtime; tests pass a fake.
 * TODO(S2): once `chat-pane:show` is in typings/electron-ipc.d.ts, the
 * default wiring can drop its cast to this untyped port.
 */
export interface ChatPaneIpc extends ChatPaneEventSource {
  invoke(channel: string, ...args: any[]): Promise<any>;
  send(channel: string, ...args: any[]): void;
}

/** A Files record as returned by `sulla-files:metadata` (snake_case API shape). */
export interface ChatPaneFilesRecord {
  id?:                 string;
  path?:               string;
  name?:               string;
  collection_id?:      string;
  current_version_id?: string;
  updated_at?:         string;
  deleted_at?:         string | null;
}
