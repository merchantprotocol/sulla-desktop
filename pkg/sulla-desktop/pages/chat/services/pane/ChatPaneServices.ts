// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ChatPaneAddress } from './ChatPaneAddress';
import { ChatPaneArtifactSource } from './ChatPaneArtifactSource';
import { ChatPaneClock } from './ChatPaneClock';
import { ChatPaneController, type ChatPaneShowOutcome } from './ChatPaneController';
import { ChatPaneFileLoader, type ChatPanePdfLoaderFactory } from './ChatPaneFileLoader';
import { ChatPaneFileWatcher, type ChatPaneTimers } from './ChatPaneFileWatcher';
import type { ChatPaneIpc } from './ChatPaneIpc';
import { ChatPaneItemIdentity } from './ChatPaneItemIdentity';
import { ChatPaneShowListener } from './ChatPaneShowListener';
import { ChatPaneSplitGeometry } from './ChatPaneSplitGeometry';
import { ChatPaneStateStore, type ChatPaneStorage } from './ChatPaneStateStore';
import { ChatPaneTabOpener, type ChatPaneTabPorts } from './ChatPaneTabOpener';
import { ChatPaneWebSession } from './ChatPaneWebSession';

import type { ChatPaneShowEvent } from '@pkg/shared/chatPane';

export interface ChatPaneServiceDependencies {
  ipc:              ChatPaneIpc;
  storage:          ChatPaneStorage | null;
  timers:           ChatPaneTimers;
  tabPorts:         ChatPaneTabPorts;
  pdfLoaderFactory: ChatPanePdfLoaderFactory;
  isVisible:        () => boolean;
  now?:             () => Date;
}

/** Composition root for one window's chat panes. Each chat gets its own controller. */
export class ChatPaneServices {
  readonly identity: ChatPaneItemIdentity;
  readonly address: ChatPaneAddress;
  readonly store: ChatPaneStateStore;
  readonly fileLoader: ChatPaneFileLoader;
  readonly artifacts: ChatPaneArtifactSource;
  readonly tabs: ChatPaneTabOpener;
  readonly clock: ChatPaneClock;
  readonly split: ChatPaneSplitGeometry;

  constructor(private readonly deps: ChatPaneServiceDependencies) {
    this.address = new ChatPaneAddress();
    this.identity = new ChatPaneItemIdentity(this.address);
    this.store = new ChatPaneStateStore(deps.storage, this.identity);
    this.fileLoader = new ChatPaneFileLoader(deps.ipc, deps.pdfLoaderFactory);
    this.artifacts = new ChatPaneArtifactSource(deps.ipc);
    this.tabs = new ChatPaneTabOpener(deps.ipc, deps.tabPorts, this.address);
    this.clock = new ChatPaneClock(deps.now);
    this.split = new ChatPaneSplitGeometry();
  }

  createController(threadId: string): ChatPaneController {
    return new ChatPaneController(threadId, this.store, this.identity, this.deps.now);
  }

  createListener(controller: ChatPaneController, onOutcome?: (outcome: ChatPaneShowOutcome, event: ChatPaneShowEvent) => void): ChatPaneShowListener {
    return new ChatPaneShowListener(this.deps.ipc, controller, onOutcome);
  }

  createFileWatcher(): ChatPaneFileWatcher {
    return new ChatPaneFileWatcher(this.deps.ipc, this.deps.timers, this.deps.isVisible);
  }

  createWebSession(url: string): ChatPaneWebSession {
    return new ChatPaneWebSession(url, this.deps.timers, this.address, this.deps.now);
  }
}
