// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ProviderCliCacheConsumerInventory, ProviderCliCacheOwnership } from './ProviderCliCacheOwnership';

/** One registered owner; releasing it twice is a no-op. */
export interface ProviderCliLiveSnapshotHold {
  release(): void;
}

/**
 * In-process inventory of the provider CLI snapshots that live (or recovering)
 * agent containers use. Sulla Desktop runs as a single instance and every
 * container launch goes through this process, so the registry is complete for
 * containers that are starting, running, or being rebuilt after they vanished.
 * Containers that already exist (running, stopped, parked) are additionally
 * protected by the janitor's mount re-check immediately before each delete.
 */
export class ProviderCliLiveSnapshotRegistry {
  private readonly holds = new Map<number, unknown>();
  private nextId = 0;

  hold(snapshot: unknown): ProviderCliLiveSnapshotHold {
    if (snapshot === undefined || snapshot === null) return { release: () => undefined };
    const id = ++this.nextId;
    this.holds.set(id, snapshot);
    return { release: () => { this.holds.delete(id) } };
  }

  /** Authoritative: this process is the only one that launches agent containers. */
  inventory(): ProviderCliCacheConsumerInventory {
    return { authoritative: true, snapshots: [...this.holds.values()] };
  }

  get size(): number {
    return this.holds.size;
  }
}

/** Released once the launch has created its container (or failed). */
export interface ProviderCliLaunchAdmission {
  readonly leased: boolean;
  release(): Promise<void>;
}

export interface ProviderCliLaunchFenceLogger {
  warn(message: string): void;
}

/**
 * Shared-lease admission for a launch or install that resolves a versioned
 * CLI path. A prune holds the exclusive lease only while it deletes, so a busy
 * lease is retried with a short backoff. A launch never fails because of the
 * lease: when it stays unavailable the launch continues with main's pre-lease
 * protection (task pins, live inventory and the janitor's mount re-check).
 */
export class ProviderCliLaunchFence {
  static readonly RETRY_DELAYS_MS: readonly number[] = [250, 1_000, 2_000, 5_000, 10_000, 15_000, 30_000];

  constructor(
    private readonly ownership: () => Promise<Pick<ProviderCliCacheOwnership, 'acquireUseLease'>>,
    private readonly logger: ProviderCliLaunchFenceLogger,
    private readonly delays: readonly number[] = ProviderCliLaunchFence.RETRY_DELAYS_MS,
    private readonly sleep: (milliseconds: number) => Promise<void> = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  ) {}

  async admit(pinnedVersionCount: number, signal?: AbortSignal): Promise<ProviderCliLaunchAdmission> {
    if (!(pinnedVersionCount > 0)) return { leased: false, release: async() => undefined };
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.delays.length; attempt++) {
      if (signal?.aborted) break;
      try {
        const lease = await (await this.ownership()).acquireUseLease();
        return { leased: true, release: () => lease.cancel() };
      } catch (error) {
        lastError = error;
      }
      if (attempt < this.delays.length) await this.sleep(this.delays[attempt]);
    }
    const detail = lastError instanceof Error ? lastError.message : String(lastError ?? 'aborted');
    this.logger.warn(`[provider-cli] CLI cache lease unavailable; launching without it: ${ detail }`);
    return { leased: false, release: async() => undefined };
  }

  /** Runs `operation` while holding a shared lease when one can be taken. */
  async run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const admission = await this.admit(1, signal);
    try {
      return await operation();
    } finally {
      await admission.release().catch((error: unknown) => {
        this.logger.warn(`[provider-cli] CLI cache lease release failed: ${ error instanceof Error ? error.message : String(error) }`);
      });
    }
  }
}
