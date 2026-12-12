// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatMessage, DynamicMemoryRequest } from './BaseLanguageModel';

/** Builds a provider-local transcript without persisting or mutating dynamic evidence. */
export class DynamicMemoryTurn {
  prepare(messages: ChatMessage[], request?: DynamicMemoryRequest): ChatMessage[] {
    const requestMessages = messages.filter(message =>
      !(message.role === 'assistant' && message.metadata?._synthetic === true));
    const insertionIndex = this.latestActionableEpisodeStart(requestMessages);
    if (insertionIndex < 0) throw new Error('Dynamic memory requires a current actionable user turn.');
    const latestEpisode = requestMessages.slice(insertionIndex);
    if (!request) return latestEpisode;

    this.validate(request);

    const contextMessage: ChatMessage = {
      role: 'assistant',
      content: request.renderedEvidence,
      metadata: { _synthetic: true, _dynamicMemoryRequestLocal: true },
    };

    return [
      contextMessage,
      ...latestEpisode,
    ];
  }

  private validate(request: DynamicMemoryRequest): void {
    if (typeof request.attemptId !== 'string' || !request.attemptId.trim()) {
      throw new Error('Dynamic memory attempt ID is required.');
    }
    if (typeof request.renderedEvidence !== 'string' || !request.renderedEvidence.trim()) {
      throw new Error('Dynamic memory evidence must be non-empty.');
    }
    if (!Array.isArray(request.revisions) || request.revisions.length === 0) {
      throw new Error('Dynamic memory requires at least one revision to acknowledge.');
    }
    if (typeof request.onDelivered !== 'function') {
      throw new Error('Dynamic memory delivery callback is required.');
    }
    const ids = new Set<string>();
    for (const revision of request.revisions) {
      if (!revision || typeof revision.id !== 'string' || !revision.id.trim() ||
        typeof revision.revision !== 'string' || !revision.revision.trim() || ids.has(revision.id)) {
        throw new Error('Dynamic memory revisions must have unique IDs and non-empty revisions.');
      }
      ids.add(revision.id);
    }
  }

  private latestActionableEpisodeStart(messages: ChatMessage[]): number {
    let latestUserIndex = -1;
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message.role === 'user' && this.hasText(message.content)) {
        latestUserIndex = index;
        break;
      }
    }
    if (latestUserIndex < 0) return -1;

    let episodeStart = latestUserIndex;
    while (episodeStart > 0 && messages[episodeStart - 1].role === 'user') episodeStart--;
    return episodeStart;
  }

  private hasText(content: ChatMessage['content']): boolean {
    if (typeof content === 'string') return content.trim().length > 0;
    return Array.isArray(content) && content.some(block =>
      block?.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0);
  }
}
