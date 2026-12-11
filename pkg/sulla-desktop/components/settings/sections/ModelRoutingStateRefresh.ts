// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ModelRoutingState, RoutingProviderInfo } from '@pkg/agent/languagemodels/modelRoutingTypes';

export type ModelRoutingPendingPatch = Partial<Pick<ModelRoutingState, 'agentsList' | 'subconsciousList' | 'classes' | 'followProviderOrder' | 'neverUse'>>;

export interface ModelRoutingStateRefreshPorts {
  read(): Promise<ModelRoutingState>;
  current(): ModelRoutingState | null;
  replace(state: ModelRoutingState): void;
  hasPendingWrites(): boolean;
  pendingPatches(): readonly ModelRoutingPendingPatch[];
  providersChanged?(): void;
}

/** Coalesces external routing refreshes while preserving local edits over fresh server-owned data. */
export class ModelRoutingStateRefresh {
  private inFlight?: Promise<void>;
  private requestedAgain = false;
  private disposed = false;
  private snapshot: ModelRoutingState | null = null;

  constructor(private readonly ports: ModelRoutingStateRefreshPorts) {}

  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.inFlight) {
      this.requestedAgain = true;
      return this.inFlight;
    }
    const read = async() => {
      do {
        this.requestedAgain = false;
        try {
          const fresh = await this.ports.read();
          if (!this.disposed) this.apply(fresh);
        } catch {
          // Keep the last usable state; a later change event or explicit reload can retry.
        }
      } while (this.requestedAgain && !this.disposed);
    };
    this.inFlight = read().finally(() => {
      this.inFlight = undefined;
      if (this.requestedAgain && !this.disposed) {
        this.requestedAgain = false;
        void this.refresh();
      }
    });
    return this.inFlight;
  }

  apply(fresh: ModelRoutingState): void {
    const previous = connectedProviderSignature(this.ports.current()?.providers ?? []);
    const visible = this.ports.hasPendingWrites()
      ? { ...clone(fresh), ...mergePendingPatches(this.ports.pendingPatches()) }
      : clone(fresh);
    this.ports.replace(visible);
    this.snapshot = clone(fresh);
    if (previous !== connectedProviderSignature(fresh.providers)) this.ports.providersChanged?.();
  }

  rollback(): ModelRoutingState | null { return this.snapshot ? clone(this.snapshot) : null }

  dispose(): void { this.disposed = true }
}

function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) }

function mergePendingPatches(patches: readonly ModelRoutingPendingPatch[]): ModelRoutingPendingPatch {
  return Object.assign({}, ...patches.map(patch => clone(patch)));
}

function connectedProviderSignature(providers: RoutingProviderInfo[]): string {
  return providers.filter(provider => provider.connected).map(provider => provider.id).sort().join('|');
}
