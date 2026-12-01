// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { TabHostChatPaneReferenceNotifier } from './TabHostChatPaneReferenceNotifier';

import { ChatPaneReferenceRepository } from '@pkg/agent/database/models/ChatPaneReferenceRepository';
import { postgresClient } from '@pkg/agent/database/PostgresClient';
import { ChatPaneReferenceRecorder, RecordingChatPaneShowPort } from '@pkg/agent/services/ChatPaneReferenceRecorder';
import { ChatPaneRouterFactory } from '@pkg/main/chatPane/ChatPaneRouterFactory';
import Logging from '@pkg/utils/logging';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

import type { ChatPaneShowPort } from '@pkg/main/chatPane/ChatPaneContracts';

/**
 * The pane router as agent tools see it: the shared router, plus a
 * "Showing in pane" chip for every successful show.
 */
export class ChatPaneChipsFactory {
  private static port: ChatPaneShowPort | undefined;

  static sharedShowPort(): ChatPaneShowPort {
    if (!this.port) {
      const logger = { log: (message: string) => Logging.background.log(message) };
      const recorder = new ChatPaneReferenceRecorder(
        new ChatPaneReferenceRepository({ transaction: work => postgresClient.transaction(client => work(client)) }),
        new TabHostChatPaneReferenceNotifier({ chatTabHosts: () => InternalTabViewManager.getInstance().chatTabHosts() }),
        logger,
      );
      this.port = new RecordingChatPaneShowPort(ChatPaneRouterFactory.shared(), recorder, logger);
    }
    return this.port;
  }
}
