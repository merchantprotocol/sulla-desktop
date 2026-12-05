// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { allResults, groupResults } from '../messages/sideDock';

import type { Artifact } from '../models/Artifact';
import type { Message } from '../models/Message';
import type { ArtifactItem, ResultItem } from '@pkg/shared/plugins/PluginBridgeProtocol';
import type { PluginProjectionPayload } from '@pkg/shared/plugins/PluginHostIpc';

/** What one chat tab knows that main cannot read itself (researchA.md §3, §8). */
export interface PluginProjectionSource {
  /** The chat's backend thread id; empty until its first reply creates the thread. */
  threadId:      string | undefined;
  /** The chat's local thread id, which also names the files its runs created. */
  localThreadId: string;
  /** Only the chat tab on screen publishes. */
  active:        boolean;
  messages:      readonly Message[];
  artifacts:     readonly Artifact[];
}

export interface PluginProjectionIpc {
  invoke(channel: 'plugins:projection', payload: PluginProjectionPayload): Promise<unknown>;
}

export interface PluginProjectionTimer {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/** Maps renderer chat state to the contract's sanitized shapes: no thread ids, paths, or tokens. */
export class PluginThreadProjectionBuilder {
  build(source: PluginProjectionSource & { threadId: string }): PluginProjectionPayload {
    return {
      threadId:  source.threadId,
      artifacts: source.artifacts.map(artifact => this.artifact(artifact)),
      results:   this.results(source.messages),
      runIds:    this.runIds(source),
    };
  }

  private artifact(artifact: Artifact): ArtifactItem {
    const item: ArtifactItem = { id: String(artifact.id), title: artifact.name, kind: artifact.kind };
    if (Number.isFinite(artifact.updatedAt)) item.updatedAt = new Date(artifact.updatedAt).toISOString();
    return item;
  }

  private results(messages: readonly Message[]): ResultItem[] {
    const createdAt = new Map(messages.map(message => [String(message.id), message.createdAt]));
    return allResults(groupResults(messages)).map(({ item, messageId }) => {
      const at = item.endedAt ?? item.startedAt ?? createdAt.get(messageId) ?? 0;
      const result: ResultItem = {
        id:    `${ item.jobId }:${ item.taskIndex }`,
        title: item.label,
        at:    new Date(at).toISOString(),
        messageId,
      };
      if (item.outcome) result.summary = item.outcome;
      if (item.status) result.status = item.status;
      return result;
    });
  }

  /** The same run ids the chat's Files drawer asks `files-ui:chat-inventory` about. */
  private runIds(source: PluginProjectionSource & { threadId: string }): string[] {
    const ids = new Set<string>([source.localThreadId, source.threadId]);
    for (const message of source.messages) {
      if (message.kind === 'subagent_exchange') {
        if (message.jobId) ids.add(message.jobId);
        if (message.conversationId) ids.add(message.conversationId);
      }
      if (message.kind === 'sulla') {
        for (const file of message.fileReferences ?? []) {
          const runId = file.fileRef?.agentRunId || file.fileRef?.createdById;
          if (runId) ids.add(runId);
        }
      }
    }
    return [...ids].filter(id => id.length > 0);
  }
}

/**
 * Pushes the active chat's projection to main, debounced, and only when it changed.
 * A background tab never publishes, and becoming active again re-sends its thread.
 */
export class PluginThreadProjectionPublisher {
  private pending: unknown = null;
  private lastSent = '';

  constructor(
    private readonly ipc: PluginProjectionIpc,
    private readonly timer: PluginProjectionTimer,
    private readonly builder = new PluginThreadProjectionBuilder(),
    private readonly debounceMs = 250,
  ) {}

  update(source: PluginProjectionSource): void {
    this.cancel();
    if (!source.active || !source.threadId) {
      // Whatever this tab sent before may be stale by the time it is active again.
      this.lastSent = '';
      return;
    }
    const threadId = source.threadId;
    this.pending = this.timer.set(() => {
      this.pending = null;
      this.publish({ ...source, threadId });
    }, this.debounceMs);
  }

  dispose(): void {
    this.cancel();
  }

  private publish(source: PluginProjectionSource & { threadId: string }): void {
    const payload = this.builder.build(source);
    const key = JSON.stringify(payload);
    if (key === this.lastSent) return;
    this.lastSent = key;
    Promise.resolve(this.ipc.invoke('plugins:projection', payload)).catch(() => {
      // Main may not be ready (or plugins are unavailable); the next change re-sends.
      if (this.lastSent === key) this.lastSent = '';
    });
  }

  private cancel(): void {
    if (this.pending === null) return;
    this.timer.clear(this.pending);
    this.pending = null;
  }
}
