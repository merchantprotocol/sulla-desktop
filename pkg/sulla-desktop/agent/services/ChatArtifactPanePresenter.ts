// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatPaneShowPort, ChatPaneShowResult } from '@pkg/main/chatPane/ChatPaneContracts';
import type { ChatArtifactRecord } from '@pkg/shared/chatArtifacts';

/** Where ChatArtifactService presents an artifact it would previously focus in the sidebar. */
export interface ChatArtifactPanePresenter {
  /** `toolCallId` is the agent tool call that asked for the show, so its chip is idempotent per call. */
  present(threadId: string, artifact: ChatArtifactRecord, toolCallId?: string): Promise<ChatPaneShowResult>;
}

/**
 * Shows an artifact in the pane of the chat that owns it. Artifacts are
 * thread-scoped, so this never climbs to another chat: a hidden agent's own
 * artifact simply isn't on screen, exactly as before the pane existed.
 */
export class ChatArtifactPaneRouterPresenter implements ChatArtifactPanePresenter {
  constructor(private readonly router: () => Promise<ChatPaneShowPort> = ChatArtifactPaneRouterPresenter.sharedRouter) {}

  async present(threadId: string, artifact: ChatArtifactRecord, toolCallId?: string): Promise<ChatPaneShowResult> {
    const router = await this.router();
    return router.show({
      callerThreadId: threadId,
      scope:          'own-thread',
      reopenIfClosed: true,
      ...(toolCallId ? { toolCallId } : {}),
      item:           { kind: 'artifact', artifactId: artifact.id, title: artifact.name.slice(0, 200) },
    });
  }

  private static async sharedRouter(): Promise<ChatPaneShowPort> {
    return (await import('@pkg/main/chatPane/ChatPaneRouterFactory')).ChatPaneRouterFactory.shared();
  }
}
