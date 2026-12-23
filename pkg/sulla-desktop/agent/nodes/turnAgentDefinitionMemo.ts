// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { BaseThreadState } from './Graph';

interface TurnDefinition<T> { userMessage: unknown; agentId: string; promise: Promise<T> }

/** Deduplicates agent-definition reads for all stages that share a graph turn. */
export class TurnAgentDefinitionMemo<T> {
  private readonly turns = new WeakMap<BaseThreadState, TurnDefinition<T>>();

  get(state: BaseThreadState, agentId: string, load: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const userMessage = [...state.messages].reverse().find(message => message.role === 'user');
    const current = this.turns.get(state);
    if (signal?.aborted) return Promise.reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    if (current && current.userMessage === userMessage && current.agentId === agentId) return current.promise;

    let abortListener: (() => void) | undefined;
    const work = Promise.resolve().then(load);
    const aborted = signal ? new Promise<T>((_resolve, reject) => {
      abortListener = () => reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      signal.addEventListener('abort', abortListener, { once: true });
      if (signal.aborted) abortListener();
    }) : undefined;
    let promise: Promise<T>;
    const result = aborted ? Promise.race([work, aborted]) : work;
    promise = result.then(value => value, error => {
      if (this.turns.get(state)?.promise === promise) this.turns.delete(state);
      throw error;
    }).finally(() => {
      if (abortListener) signal?.removeEventListener('abort', abortListener);
    });
    this.turns.set(state, { userMessage, agentId, promise });
    return promise;
  }

  clear(state: BaseThreadState): void { this.turns.delete(state) }
}

export const turnAgentDefinitionMemo = new TurnAgentDefinitionMemo<any>();
