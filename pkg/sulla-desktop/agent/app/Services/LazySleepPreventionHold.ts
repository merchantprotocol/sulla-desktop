// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentWorkPowerHold } from './AgentWorkSleepPrevention';

export interface ChatActivityPowerApi {
  acquireChatActivity(key: string): void;
  releaseChatActivity(key: string): void;
}

export type ChatActivityPowerApiLoader = () => Promise<ChatActivityPowerApi>;

/**
 * Resolves the main-process sleep-prevention module on first use instead of at import,
 * so loading the agent job provider never depends on that module (or a test's mock of it).
 * Calls are applied in order; a failure is logged and never thrown into job-state listeners.
 */
export class LazySleepPreventionHold implements AgentWorkPowerHold {
  private api?: Promise<ChatActivityPowerApi>;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly load: ChatActivityPowerApiLoader = () => import('@pkg/main/SleepPreventionService'),
    private readonly warn: (message: string, error: unknown) => void = (message, error) => console.warn(message, error),
  ) {}

  acquire(key: string): void { this.enqueue(api => api.acquireChatActivity(key), `acquire ${ key }`) }

  release(key: string): void { this.enqueue(api => api.releaseChatActivity(key), `release ${ key }`) }

  /** Resolves once every call issued so far has been applied (or has failed and been logged). */
  settled(): Promise<void> { return this.queue }

  private enqueue(apply: (api: ChatActivityPowerApi) => void, label: string): void {
    this.queue = this.queue
      .then(async() => apply(await this.resolveApi()))
      .catch(error => this.warn(`[AgentWorkSleepPrevention] Could not ${ label }:`, error));
  }

  private resolveApi(): Promise<ChatActivityPowerApi> {
    if (!this.api) {
      const loading = this.load();
      this.api = loading;
      // A failed load is retried on the next call rather than cached forever.
      loading.catch(() => { if (this.api === loading) this.api = undefined });
    }
    return this.api;
  }
}
