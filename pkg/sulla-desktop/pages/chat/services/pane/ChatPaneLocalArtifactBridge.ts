// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { watch, type InjectionKey, type Ref, type WatchStopHandle } from 'vue';

import type { ArtifactOpenRequest } from '@pkg/pages/chat/controller/ChatController';
import type { Artifact } from '@pkg/pages/chat/models/Artifact';
import type { ArtifactId } from '@pkg/pages/chat/types/chat';
import type { ChatPaneShowEvent } from '@pkg/shared/chatPane';

/** The chat's in-memory artifact list (ChatController.artifacts). */
export type ChatPaneLocalArtifactList = Ref<{ list: Artifact[]; activeId: ArtifactId | null }>;

/** The chat state the bridge follows (ChatController satisfies it). */
export interface ChatPaneLocalArtifactSource {
  readonly artifacts:     ChatPaneLocalArtifactList;
  /** Bumps on every openArtifact call, including a repeat open of the active artifact. */
  readonly artifactOpens: Ref<ArtifactOpenRequest | null>;
}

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
 * view only opens from the user's own click on a patch, so it opens the pane, and
 * every such click shows it again (a repeat open of the active patch does not change
 * activeId, so the explicit open request is what carries it).
 */
export class ChatPaneLocalArtifactBridge implements ChatPaneLocalArtifacts {
  private stopWatching: WatchStopHandle | null = null;
  private sequence = 0;

  constructor(
    private readonly source: ChatPaneLocalArtifactSource,
    private readonly threadId: () => string,
    private readonly show: (event: ChatPaneShowEvent) => unknown,
    private readonly now: () => Date = () => new Date(),
  ) {}

  find(artifactId: string): Artifact | null {
    return this.source.artifacts.value.list.find(artifact => artifact.id === artifactId && !artifact.persistent) ?? null;
  }

  /**
   * Follows the chat's active artifact and its explicit opens. A newly activated
   * unsaved artifact goes to the pane; a repeat open of the active one goes again
   * only when it is the user's (agent re-opens of a workflow run stay quiet).
   */
  start(): void {
    if (this.stopWatching) return;
    this.stopWatching = watch(
      () => [this.source.artifacts.value.activeId, this.source.artifactOpens.value?.sequence ?? 0] as const,
      ([activeId, sequence], [previousId, previousSequence]) => {
        if (activeId && activeId !== previousId) {
          this.present(activeId);
          return;
        }
        const opened = sequence !== previousSequence ? this.source.artifactOpens.value?.artifactId : null;
        if (opened && this.originOf(opened) === 'user') this.present(opened);
      },
    );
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
      origin:    this.originFor(artifact),
      shownAt:   this.now().toISOString(),
    });
  }

  private originOf(artifactId: string): ChatPaneShowEvent['origin'] | null {
    const artifact = this.find(artifactId);
    return artifact ? this.originFor(artifact) : null;
  }

  private originFor(artifact: Artifact): ChatPaneShowEvent['origin'] {
    return artifact.kind === 'workflow' ? 'agent' : 'user';
  }
}
