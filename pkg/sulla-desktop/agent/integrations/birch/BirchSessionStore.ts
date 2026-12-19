// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// "Sulla" is a trademark. See TRADEMARK.md.

export interface BirchMcpToolAnnotations {
  readOnlyHint?: boolean;
  idempotentHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
}

export interface BirchMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: BirchMcpToolAnnotations;
}

export interface BirchSessionStoreOptions {
  toolsCacheTtlMs?: number;
  now?: () => number;
}

export interface BirchAccountSessionEntry {
  sessionId: string | null;
  protocolVersion: string | null;
  initializedAt: number | null;
  toolsCache: BirchMcpTool[] | null;
  toolsCachedAt: number | null;
  inFlightInit: Promise<string | null> | null;
  refreshEpoch: number;
  inFlightRefresh: Promise<boolean> | null;
}

export interface BirchSessionSnapshot {
  sessionId: string | null;
  protocolVersion: string | null;
  initializedAt: number | null;
}

/**
 * Instance-scoped per-account session, TTL-bounded tool catalog cache, initialization coalescing,
 * and serialized OAuth refresh-epoch store. Strictly isolates state per accountId.
 */
export class BirchSessionStore {
  static readonly DEFAULT_TOOLS_CACHE_TTL_MS = 15 * 60 * 1000;

  private readonly entries = new Map<string, BirchAccountSessionEntry>();
  private readonly teardownGenerations = new Map<string, number>();
  private readonly toolsCacheTtlMs: number;
  private readonly now: () => number;

  constructor(options: BirchSessionStoreOptions = {}) {
    this.toolsCacheTtlMs =
      typeof options.toolsCacheTtlMs === 'number' &&
      Number.isFinite(options.toolsCacheTtlMs) &&
      options.toolsCacheTtlMs > 0
        ? Math.floor(options.toolsCacheTtlMs)
        : BirchSessionStore.DEFAULT_TOOLS_CACHE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  getToolsCacheTtlMs(): number {
    return this.toolsCacheTtlMs;
  }

  getTeardownGeneration(accountId: string): number {
    return this.teardownGenerations.get(accountId) ?? 0;
  }

  getSession(accountId: string): BirchSessionSnapshot {
    const entry = this.entries.get(accountId);
    if (!entry) {
      return { sessionId: null, protocolVersion: null, initializedAt: null };
    }
    return {
      sessionId:       entry.sessionId,
      protocolVersion: entry.protocolVersion,
      initializedAt:   entry.initializedAt,
    };
  }

  hasActiveSession(accountId: string): boolean {
    const entry = this.entries.get(accountId);
    return entry !== undefined && entry.initializedAt !== null;
  }

  setSession(
    accountId: string,
    sessionId: string | null,
    protocolVersion: string | null,
    initializedAt = this.now(),
  ): void {
    const entry = this.getOrCreateEntry(accountId);
    entry.sessionId = sessionId;
    entry.protocolVersion = protocolVersion;
    entry.initializedAt = initializedAt;
  }

  /**
   * Coalesces concurrent MCP `initialize` calls for the same account onto a single
   * in-flight handshake while keeping other accounts completely independent.
   */
  getOrCreateInitPromise(
    accountId: string,
    initFn: () => Promise<string | null>,
  ): Promise<string | null> {
    const entry = this.getOrCreateEntry(accountId);
    if (entry.inFlightInit) {
      return entry.inFlightInit;
    }

    const promise = Promise.resolve()
      .then(() => initFn())
      .finally(() => {
        const current = this.entries.get(accountId);
        if (current === entry && current.inFlightInit === promise) {
          current.inFlightInit = null;
        }
      });

    entry.inFlightInit = promise;
    return promise;
  }

  /**
   * Clears cached MCP session headers, tools cache, and in-flight init for an account
   * (e.g., on HTTP 404/410 expired session) while preserving its OAuth refresh epoch.
   * When `expectedSessionId` is provided, skips invalidation if another concurrent call
   * has already rotated the account onto a newer session.
   */
  invalidateSession(accountId: string, expectedSessionId?: string | null): void {
    const entry = this.entries.get(accountId);
    if (!entry) return;
    if (expectedSessionId !== undefined && entry.sessionId !== expectedSessionId) {
      return;
    }
    entry.sessionId = null;
    entry.protocolVersion = null;
    entry.initializedAt = null;
    entry.toolsCache = null;
    entry.toolsCachedAt = null;
    entry.inFlightInit = null;
  }

  /** Removes all cached session, tool, and refresh state for one disconnected account. */
  teardownAccount(accountId: string): void {
    this.teardownGenerations.set(accountId, (this.teardownGenerations.get(accountId) ?? 0) + 1);
    this.entries.delete(accountId);
  }

  getCachedTools(accountId: string): BirchMcpTool[] | null {
    const tools = this.getValidToolsCache(accountId);
    if (tools === null) return null;
    return tools.map(tool => this.cloneTool(tool));
  }

  getCachedTool(accountId: string, toolName: string): BirchMcpTool | null {
    const tools = this.getValidToolsCache(accountId);
    if (tools === null) return null;
    const found = tools.find(tool => tool.name === toolName);
    return found ? this.cloneTool(found) : null;
  }

  setCachedTools(accountId: string, tools: BirchMcpTool[]): void {
    const entry = this.getOrCreateEntry(accountId);
    entry.toolsCache = tools.map(tool => this.cloneTool(tool));
    entry.toolsCachedAt = this.now();
  }

  clearCachedTools(accountId: string): void {
    const entry = this.entries.get(accountId);
    if (!entry) return;
    entry.toolsCache = null;
    entry.toolsCachedAt = null;
  }

  getRefreshEpoch(accountId: string): number {
    return this.entries.get(accountId)?.refreshEpoch ?? 0;
  }

  /**
   * Coalesces concurrent 401-triggered refreshes for an account onto ONE token rotation:
   * - If `refreshEpoch > seenEpoch`, another caller already rotated the token since
   *   this request was dispatched -> return true without double-refreshing.
   * - If a refresh is already in flight -> await that same promise.
   * - Otherwise run `refreshFn` once and increment `refreshEpoch` on success.
   */
  runSerializedRefresh(
    accountId: string,
    seenEpoch: number,
    refreshFn: () => Promise<boolean>,
  ): Promise<boolean> {
    const entry = this.getOrCreateEntry(accountId);

    if (entry.refreshEpoch > seenEpoch) {
      return Promise.resolve(true);
    }

    if (entry.inFlightRefresh) {
      return entry.inFlightRefresh;
    }

    const promise = Promise.resolve()
      .then(() => refreshFn())
      .then((refreshed) => {
        if (refreshed && this.entries.get(accountId) === entry) {
          entry.refreshEpoch += 1;
        }
        return Boolean(refreshed);
      })
      .finally(() => {
        const current = this.entries.get(accountId);
        if (current === entry && current.inFlightRefresh === promise) {
          current.inFlightRefresh = null;
        }
      });

    entry.inFlightRefresh = promise;
    return promise;
  }

  private getValidToolsCache(accountId: string): BirchMcpTool[] | null {
    const entry = this.entries.get(accountId);
    if (!entry || entry.toolsCache === null || entry.toolsCachedAt === null) {
      return null;
    }
    if (this.now() - entry.toolsCachedAt >= this.toolsCacheTtlMs) {
      entry.toolsCache = null;
      entry.toolsCachedAt = null;
      return null;
    }
    return entry.toolsCache;
  }

  private cloneTool(tool: BirchMcpTool): BirchMcpTool {
    return {
      name:        tool.name,
      description: tool.description,
      inputSchema: { ...tool.inputSchema },
      ...(tool.annotations ? { annotations: { ...tool.annotations } } : {}),
    };
  }

  private getOrCreateEntry(accountId: string): BirchAccountSessionEntry {
    let entry = this.entries.get(accountId);
    if (!entry) {
      entry = {
        sessionId:       null,
        protocolVersion: null,
        initializedAt:   null,
        toolsCache:      null,
        toolsCachedAt:   null,
        inFlightInit:    null,
        refreshEpoch:    0,
        inFlightRefresh: null,
      };
      this.entries.set(accountId, entry);
    }
    return entry;
  }
}
