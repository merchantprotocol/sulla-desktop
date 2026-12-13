// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentRecallQueryOptions, AgentRecallSuggestion } from '../../main/AgentUseCaseRecallQuery';
import type { SuggestionOptions, UseCaseSuggestion } from '../useCases/UseCaseSuggestionIndex';

type QueryOptions = Pick<AgentRecallQueryOptions, 'types' | 'limit' | 'allowedSlugs' | 'minScore'>;

export interface UseCaseSuggestionQuery {
  query(text: string, options: QueryOptions): Promise<AgentRecallSuggestion[]>;
}

export interface SuggestionIpcInvoker {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
}

export interface DirectUseCaseSuggestionSource {
  queryUseCaseSuggestions(text: string, options?: SuggestionOptions): Promise<UseCaseSuggestion[]>;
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

/**
 * In-process main-thread adapter used when agent middleware runs inside
 * Electron main (where renderer-only ipcRenderer is unavailable). Reuses
 * AgentUseCaseRecallQuery so allowlist, limit and type validation stay
 * identical to the IPC channel.
 */
export class DirectUseCaseSuggestionQuery implements UseCaseSuggestionQuery {
  constructor(private readonly getSource: () => Promise<DirectUseCaseSuggestionSource | null>) {}

  async query(text: string, options: QueryOptions): Promise<AgentRecallSuggestion[]> {
    const source = await this.getSource();
    if (!source) return [];
    const { AgentUseCaseRecallQuery } = await import('../../main/AgentUseCaseRecallQuery');
    const recallQuery = new AgentUseCaseRecallQuery({
      suggest: async(queryText, queryOptions) => {
        const rows = await source.queryUseCaseSuggestions(queryText, queryOptions);
        return rows.flatMap(row => row.type === 'skill' || row.type === 'agent'
          ? [{ type: row.type, slug: row.slug, title: row.title, description: row.description, score: row.score, reason: row.reason }]
          : []);
      },
    });
    const response = await recallQuery.query(text, options);
    return response.items;
  }
}

/** Picks IPC in renderer contexts and the watcher-owned index in Electron main. */
export class UseCaseSuggestionQueryResolver {
  static resolve(
    ipc?: Partial<SuggestionIpcInvoker> | null,
    getMainSource: () => Promise<DirectUseCaseSuggestionSource | null> = async() => {
      const { getSullaFilesWatcher } = await import('../../main/sullaFilesWatcher');
      return getSullaFilesWatcher();
    },
  ): UseCaseSuggestionQuery {
    if (ipc && typeof ipc.invoke === 'function') {
      return new IpcUseCaseSuggestionQuery(ipc as SuggestionIpcInvoker);
    }
    return new DirectUseCaseSuggestionQuery(getMainSource);
  }
}
