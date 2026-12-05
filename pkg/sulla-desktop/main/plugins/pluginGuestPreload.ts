// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Preload for plugin <webview> guests (webpack entry `pluginGuestPreload` →
// resources/pluginGuestPreload.js). Main pins it in PluginWebviewGuard; the
// guest runs sandboxed with context isolation, so the page gets only
// `window.sullaPlugin.request/subscribe` and never ipcRenderer or Node.

import { contextBridge, ipcRenderer } from 'electron';

import { PluginGuestBridge } from './PluginGuestBridge';

contextBridge.exposeInMainWorld('sullaPlugin', new PluginGuestBridge(ipcRenderer, {
  setTimeout:   (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
}).api());
