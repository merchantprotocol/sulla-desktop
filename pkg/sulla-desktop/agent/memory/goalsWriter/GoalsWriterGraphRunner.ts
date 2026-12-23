// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { BaseThreadState, Graph } from '../../nodes/Graph';

export interface GoalsWriterGraphCreateOptions {
  readonly threadId: string;
  readonly systemPrompt: string;
  readonly userMessage: string;
  readonly responseHandler: (response: string, state: BaseThreadState) => void;
  readonly abort?: AbortController;
}

export interface GoalsWriterGraphFactory {
  createGoalsWriter(options: GoalsWriterGraphCreateOptions): Promise<{
    readonly graph: Graph<BaseThreadState>;
    readonly state: BaseThreadState;
    readonly threadId: string;
  }>;
}

/** One silent Subconscious turn, isolated from the source chat's runtime scope and bounded by a deadline. */
export class GoalsWriterGraphRunner {
  static readonly DEFAULT_TIMEOUT_MS = 8 * 60_000;

  constructor(
    private readonly factory?: GoalsWriterGraphFactory,
    private readonly timeoutMs = GoalsWriterGraphRunner.DEFAULT_TIMEOUT_MS,
  ) {}

  async run(options: GoalsWriterGraphCreateOptions, signal?: AbortSignal): Promise<void> {
    const abort = new AbortController();
    if (signal?.aborted) abort.abort();
    const onParentAbort = () => abort.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });

    let timeout: ReturnType<typeof setTimeout> | null = setTimeout(() => abort.abort(), this.timeoutMs);
    (timeout as { unref?: () => void }).unref?.();
    let rejectOnAbort: ((error: Error) => void) | null = null;
    const aborted = new Promise<never>((_resolve, reject) => { rejectOnAbort = reject; });
    const onAbort = () => rejectOnAbort?.(new Error('goals writer turn aborted'));
    abort.signal.addEventListener('abort', onAbort, { once: true });

    try {
      await Promise.race([this.execute({ ...options, abort }), aborted]);
    } finally {
      abort.signal.removeEventListener('abort', onAbort);
      signal?.removeEventListener('abort', onParentAbort);
      if (timeout) clearTimeout(timeout);
      timeout = null;
    }
  }

  private async execute(options: GoalsWriterGraphCreateOptions & { readonly abort: AbortController }): Promise<void> {
    const factory = this.factory ?? await this.loadFactory();
    if (options.abort.signal.aborted) throw new Error('goals writer turn aborted');
    const { graph, state } = await factory.createGoalsWriter(options);
    if (options.abort.signal.aborted) throw new Error('goals writer turn aborted');
    await graph.execute(state, 'subconscious', { maxIterations: 1 });
  }

  private async loadFactory(): Promise<GoalsWriterGraphFactory> {
    const { GraphRegistry } = await import('../../services/GraphRegistry');
    return GraphRegistry;
  }
}
