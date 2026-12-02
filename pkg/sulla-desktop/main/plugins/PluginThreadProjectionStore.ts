// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ArtifactItem, ResultItem } from '@pkg/shared/plugins/PluginBridgeProtocol';
import type { PluginProjectionPayload } from '@pkg/shared/plugins/PluginHostIpc';
import { PluginBridgeRedactor } from './PluginBridgeRedactor';

export interface PluginThreadProjection {
  artifacts: ArtifactItem[];
  results:   ResultItem[];
  runIds:    string[];
}

export type PluginProjectionPart = 'artifacts' | 'results' | 'runIds';
export type PluginProjectionListener = (threadId: string, changed: readonly PluginProjectionPart[]) => void;

/**
 * Renderer-only chat data (artifacts, transcript results, Files run ids) that the trusted host
 * pushes for a thread through `plugins:projection`. Every field is re-built from an allowlist
 * so nothing extra (paths, tokens, thread ids) can ride along to a plugin.
 */
export class PluginThreadProjectionStore {
  static readonly MAX_ITEMS = 500;
  static readonly MAX_THREADS = 64;
  private static readonly MAX_TEXT = 500;
  private static readonly MAX_ID = 300;

  private readonly threads = new Map<string, PluginThreadProjection>();
  private readonly listeners = new Set<PluginProjectionListener>();

  constructor(private readonly redactor: PluginBridgeRedactor = new PluginBridgeRedactor()) {}

  get(threadId: string): PluginThreadProjection {
    return this.threads.get(threadId) ?? { artifacts: [], results: [], runIds: [] };
  }

  /** Validates and stores a host projection. Throws on a malformed payload. */
  put(payload: PluginProjectionPayload): void {
    const threadId = this.id(payload?.threadId);
    if (!threadId) throw new Error('A thread id is required.');
    if (!Array.isArray(payload.artifacts) || !Array.isArray(payload.results) || !Array.isArray(payload.runIds)) {
      throw new Error('artifacts, results and runIds must be arrays.');
    }
    const next: PluginThreadProjection = {
      artifacts: this.cap(payload.artifacts).map(item => this.artifact(item)).filter((item): item is ArtifactItem => !!item),
      results:   this.cap(payload.results).map(item => this.result(item)).filter((item): item is ResultItem => !!item),
      runIds:    [...new Set(this.cap(payload.runIds).map(id => this.id(id)).filter((id): id is string => !!id))],
    };
    const previous = this.threads.get(threadId);
    const changed = (['artifacts', 'results', 'runIds'] as const)
      .filter(part => JSON.stringify(previous?.[part] ?? []) !== JSON.stringify(next[part]));
    this.threads.delete(threadId);
    this.threads.set(threadId, next);
    while (this.threads.size > PluginThreadProjectionStore.MAX_THREADS) this.threads.delete(this.threads.keys().next().value as string);
    if (changed.length) for (const listener of [...this.listeners]) listener(threadId, changed);
  }

  onChange(listener: PluginProjectionListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener) };
  }

  private artifact(value: unknown): ArtifactItem | null {
    const item = value as Partial<ArtifactItem> | null;
    const id = this.id(item?.id);
    if (!id) return null;
    return {
      id,
      title: this.text(item?.title) ?? '',
      kind:  this.text(item?.kind) ?? 'artifact',
      ...(this.text(item?.updatedAt) ? { updatedAt: this.text(item?.updatedAt) as string } : {}),
    };
  }

  private result(value: unknown): ResultItem | null {
    const item = value as Partial<ResultItem> | null;
    const id = this.id(item?.id);
    if (!id) return null;
    const summary = this.text(item?.summary);
    const status = this.text(item?.status);
    const messageId = this.id(item?.messageId);
    return {
      id,
      title: this.text(item?.title) ?? '',
      at:    this.text(item?.at) ?? '',
      ...(summary ? { summary } : {}),
      ...(status ? { status } : {}),
      ...(messageId ? { messageId } : {}),
    };
  }

  private cap(list: unknown[]): unknown[] {
    return list.slice(0, PluginThreadProjectionStore.MAX_ITEMS);
  }

  private id(value: unknown): string | null {
    return typeof value === 'string' && value.trim() && value.length <= PluginThreadProjectionStore.MAX_ID ? value : null;
  }

  private text(value: unknown): string | null {
    return typeof value === 'string' && value ? this.redactor.redact(value, PluginThreadProjectionStore.MAX_TEXT) : null;
  }
}
