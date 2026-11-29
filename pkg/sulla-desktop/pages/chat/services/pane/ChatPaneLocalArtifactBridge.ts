// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { watch, type InjectionKey, type Ref, type WatchStopHandle } from 'vue';

import type { Artifact } from '@pkg/pages/chat/models/Artifact';
import type { ArtifactId } from '@pkg/pages/chat/types/chat';
import type { ChatPaneShowEvent } from '@pkg/shared/chatPane';

/** The chat's in-memory artifact list (ChatController.artifacts). */
export type ChatPaneLocalArtifactList = Ref<{ list: Artifact[]; activeId: ArtifactId | null }>;

/** Finds an unsaved artifact of this chat by id (workflow-run and patch views). */
export interface ChatPaneLocalArtifacts {
  find(artifactId: string): Artifact | null;
}

export const CHAT_PANE_LOCAL_ARTIFACTS_KEY: InjectionKey<ChatPaneLocalArtifacts> = Symbol('chat-pane-local-artifacts');

/**
 * Shows a chat's unsaved artifacts in its pane. Saved artifacts (chat/artifact_*)
 * reach the pane from the main process; workflow-run views and a patch's "Open"
 * only ever lived in the chat controller, so they come through here.
 *
 * A workflow run is agent work: it never reopens a pane the user closed. A code
 * view only opens from the user's own click on a patch, so it opens the pane.
 */
export class ChatPaneLocalArtifactBridge implements ChatPaneLocalArtifacts {
  private stopWatching: WatchStopHandle | null = null;
  private sequence = 0;

  constructor(
    private readonly artifacts: ChatPaneLocalArtifactList,
    private readonly threadId: () => string,
    private readonly show: (event: ChatPaneShowEvent) => unknown,
    private readonly now: () => Date = () => new Date(),
  ) {}

  find(artifactId: string): Artifact | null {
    return this.artifacts.value.list.find(artifact => artifact.id === artifactId && !artifact.persistent) ?? null;
  }

  /** Follows the chat's active artifact; a newly activated unsaved one goes to the pane. */
  start(): void {
    if (this.stopWatching) return;
    this.stopWatching = watch(() => this.artifacts.value.activeId, (activeId, previousId) => {
      if (activeId && activeId !== previousId) this.present(activeId);
    });
  }

  stop(): void {
    this.stopWatching?.();
    this.stopWatching = null;
  }

  private present(artifactId: string): void {
    const threadId = this.threadId();
    const artifact = this.find(artifactId);
    if (!threadId || !artifact) return;
    this.sequence += 1;
    this.show({
      requestId: `local-artifact:${ artifactId }:${ this.sequence }`,
      threadId,
      item:      { kind: 'artifact', artifactId, ...(artifact.name ? { title: artifact.name } : {}) },
      origin:    artifact.kind === 'workflow' ? 'agent' : 'user',
      shownAt:   this.now().toISOString(),
    });
  }
}
