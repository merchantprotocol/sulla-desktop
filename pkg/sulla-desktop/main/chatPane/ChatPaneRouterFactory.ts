// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ChatPaneRouter } from './ChatPaneRouter';
import { RootChatResolver } from './RootChatResolver';
import { VisibleChatLocator } from './VisibleChatLocator';

import { AgentJobMessagingModel } from '@pkg/agent/database/models/AgentJobMessagingModel';
import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import Logging from '@pkg/utils/logging';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

/**
 * Composes the one production router. A single instance is shared by every
 * tool so concurrent identical requests from different agents coalesce.
 */
export class ChatPaneRouterFactory {
  private static router: ChatPaneRouter | undefined;

  static shared(): ChatPaneRouter {
    this.router ??= new ChatPaneRouter(
      new RootChatResolver({ taskForThread: threadId => AgentJobMessagingModel.taskForThread(threadId) }),
      new VisibleChatLocator(
        { chatTabHosts: () => InternalTabViewManager.getInstance().chatTabHosts() },
        { getByIds: ids => ConversationHistoryModel.getByIds(ids) },
      ),
      { logger: { log: message => Logging.background.log(message) } },
    );
    return this.router;
  }
}
