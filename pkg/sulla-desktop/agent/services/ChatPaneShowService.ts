// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  ChatPaneAuthorization,
  ChatPaneRejection,
  ChatPaneShowPort,
  ChatPaneShowResult,
} from '@pkg/main/chatPane/ChatPaneContracts';
import { ChatPaneUrlPolicy } from '@pkg/main/chatPane/ChatPaneUrlPolicy';
import type { ChatArtifactRecord } from '@pkg/shared/chatArtifacts';
import { ChatPaneChipTitlePolicy } from '@pkg/shared/chatPaneReference';

export interface ChatPaneArtifactLookup {
  get(threadId: string, idOrName: string): Promise<ChatArtifactRecord>;
}

export interface ChatPaneShowInput {
  /** Trusted invocation thread. */
  callerThreadId: string;
  url?:           unknown;
  artifactId?:    unknown;
  title?:         unknown;
  toolCallId?:    string;
}

/**
 * Behind chat/show_in_pane: validates exactly one URL or artifact and asks
 * main to show it in the pane of the chat that owns the caller. A URL lands
 * in the caller's own chat if open, otherwise only in its root chat if open.
 * An artifact may only be shown in the caller's own chat, the chat it belongs to.
 */
export class ChatPaneShowService {
  constructor(
    private readonly router: () => Promise<ChatPaneShowPort>,
    private readonly artifacts: () => Promise<ChatPaneArtifactLookup>,
    private readonly urls = new ChatPaneUrlPolicy(),
    private readonly titles = new ChatPaneChipTitlePolicy(),
  ) {}

  async show(input: ChatPaneShowInput): Promise<ChatPaneShowResult> {
    const hasUrl = this.present(input.url);
    const hasArtifact = this.present(input.artifactId);
    if (hasUrl === hasArtifact) {
      return this.reject('invalid-request', 'Give exactly one of url or artifactId.');
    }
    if (input.title !== undefined && typeof input.title !== 'string') return this.reject('invalid-request', 'title must be text.');
    const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : undefined;

    if (hasUrl) {
      const verdict = this.urls.validate(input.url);
      if (!verdict.ok) return this.reject('invalid-url', verdict.message);
      const router = await this.router();
      return router.show({
        callerThreadId: input.callerThreadId,
        scope:          'ancestry',
        reopenIfClosed: true,
        toolCallId:     input.toolCallId,
        item:           { kind: 'url', url: verdict.url, ...(title ? { title } : {}) },
      });
    }

    if (typeof input.artifactId !== 'string') return this.reject('invalid-request', 'artifactId must be text.');
    const requested = input.artifactId.trim();
    const router = await this.router();
    return router.show({
      callerThreadId: input.callerThreadId,
      // Artifacts are thread-scoped: only the caller's own chat can load them,
      // so they never climb to a lead or root chat.
      scope:          'own-thread',
      reopenIfClosed: true,
      toolCallId:     input.toolCallId,
      item:           { kind: 'artifact', artifactId: requested, ...(title ? { title } : {}) },
      authorize:      targetThreadId => this.authorizeArtifact(targetThreadId, requested, title),
    });
  }

  /** Thread-scoped lookup: an artifact from any other chat is reported as not belonging here. */
  private async authorizeArtifact(targetThreadId: string, requested: string, title?: string): Promise<ChatPaneAuthorization> {
    let artifact: ChatArtifactRecord;
    try {
      artifact = await (await this.artifacts()).get(targetThreadId, requested);
    } catch {
      return this.reject('artifact-other-chat', 'That artifact was not found in the chat this pane belongs to. Artifacts can only be shown in the chat that owns them.');
    }
    if (artifact.threadId !== targetThreadId) {
      return this.reject('artifact-other-chat', 'That artifact belongs to a different chat. Artifacts can only be shown in the chat that owns them.');
    }
    if (artifact.isDeleted) return this.reject('artifact-not-found', 'That artifact was deleted.');
    // The title becomes the saved chip label: a URL-like one falls back to the
    // artifact's own name, and to the neutral "Artifact" label if that is unsafe too.
    const safeTitle = this.titles.safe(title) ?? this.titles.safe(artifact.name);
    return { ok: true, item: { kind: 'artifact', artifactId: artifact.id, ...(safeTitle ? { title: safeTitle } : {}) } };
  }

  private present(value: unknown): boolean {
    return value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '');
  }

  private reject(reason: ChatPaneRejection['reason'], message: string): ChatPaneRejection {
    return { status: 'rejected', reason, message };
  }
}
