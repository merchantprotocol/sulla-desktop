// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentRecallQueryOptions, AgentRecallSuggestion, AgentUseCaseRecallQuery } from '../../main/AgentUseCaseRecallQuery';

type QueryOptions = Pick<AgentRecallQueryOptions, 'types' | 'limit' | 'allowedSlugs' | 'minScore'>;

export interface UseCaseSuggestionQuery {
  query(text: string, options: QueryOptions): Promise<AgentRecallSuggestion[]>;
}

export interface SuggestionIpcInvoker {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
}

export interface UseCaseSuggestionQueryResolverDeps {
  loadIpcRenderer(): Promise<SuggestionIpcInvoker | undefined>;
  loadDirectQuery(): Promise<UseCaseSuggestionQuery>;
}

/** Adapter across the agent/main-process boundary; index state stays in main. */
export class IpcUseCaseSuggestionQuery implements UseCaseSuggestionQuery {
  constructor(private readonly ipc: SuggestionIpcInvoker) {}

  async query(text: string, options: QueryOptions): Promise<AgentRecallSuggestion[]> {
    const response = await this.ipc.invoke('use-case-recall:query', text, options);
    if (!response || typeof response !== 'object' || !Array.isArray((response as any).items)) return [];
    return (response as { items: AgentRecallSuggestion[] }).items;
  }
}

/** Direct in-process adapter for Electron main / Node agent runs where ipcRenderer is unavailable. */
export class DirectUseCaseSuggestionQuery implements UseCaseSuggestionQuery {
  constructor(private readonly recallQuery: Pick<AgentUseCaseRecallQuery, 'query'>) {}

  async query(text: string, options: QueryOptions): Promise<AgentRecallSuggestion[]> {
    const response = await this.recallQuery.query(text, options);
    return Array.isArray(response?.items) ? response.items : [];
  }
}

/** Picks renderer IPC when available and falls back to the main-process watcher query directly. */
export class UseCaseSuggestionQueryResolver {
  constructor(private readonly deps: UseCaseSuggestionQueryResolverDeps = UseCaseSuggestionQueryResolver.defaultDeps()) {}

  async resolve(): Promise<UseCaseSuggestionQuery> {
    const ipc = await this.deps.loadIpcRenderer();
    if (ipc && typeof ipc.invoke === 'function') {
      return new IpcUseCaseSuggestionQuery(ipc);
    }
    return this.deps.loadDirectQuery();
  }

  private static defaultDeps(): UseCaseSuggestionQueryResolverDeps {
    return {
      loadIpcRenderer: async() => {
        try {
          const mod = await import('@pkg/utils/ipcRenderer');
          return (mod as { ipcRenderer?: SuggestionIpcInvoker }).ipcRenderer;
        } catch {
          return undefined;
        }
      },
      loadDirectQuery: async() => {
        const [{ getSullaFilesWatcher }, { createAgentRecallQuery }] = await Promise.all([
          import('../../main/sullaFilesWatcher'),
          import('../../main/useCaseSuggestionIpc'),
        ]);
        return new DirectUseCaseSuggestionQuery(createAgentRecallQuery(getSullaFilesWatcher()));
      },
    };
  }
}
