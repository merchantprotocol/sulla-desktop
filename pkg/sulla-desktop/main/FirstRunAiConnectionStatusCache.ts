// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface AiConnectionStatus { pending: string[]; connected: boolean; loading: boolean }

/**
 * Collapses concurrent status probes. Only a positive result (connected, not loading)
 * is cached; disconnected or loading results always re-read so a connection finished
 * in the main process is seen immediately.
 *
 * A positive result is fresh for `ttlMs`. After that, until `staleMs`, it is returned
 * at once while one background read refreshes it (a send must not wait 1-3 s on
 * vault account lookups). A refresh that comes back negative drops the cached value,
 * and `invalidate()` (account changes) drops it too.
 */
export class FirstRunAiConnectionStatusCache {
  private cached?: { value: AiConnectionStatus; freshUntil: number; staleUntil: number };
  private inFlight?: Promise<AiConnectionStatus>;
  private generation = 0;

  constructor(
    private readonly read: () => Promise<AiConnectionStatus>,
    private readonly ttlMs = 30_000,
    private readonly now = () => Date.now(),
    private readonly staleMs = 10 * 60_000,
  ) {}

  get(): Promise<AiConnectionStatus> {
    const now = this.now();
    if (this.cached && this.cached.freshUntil > now) return Promise.resolve(this.cached.value);
    if (this.cached && this.cached.staleUntil > now) {
      const stale = this.cached.value;
      void this.refresh().catch(() => undefined);
      return Promise.resolve(stale);
    }
    return this.refresh();
  }

  invalidate(): void { this.cached = undefined; this.generation++; this.inFlight = undefined }

  private refresh(): Promise<AiConnectionStatus> {
    if (this.inFlight) return this.inFlight;
    const generation = this.generation;
    const request = this.read().then(value => {
      if (generation === this.generation) {
        const at = this.now();
        this.cached = value.connected && !value.loading
          ? { value, freshUntil: at + this.ttlMs, staleUntil: at + Math.max(this.ttlMs, this.staleMs) }
          : undefined;
      }
      return value;
    });
    this.inFlight = request;
    void request.then(
      () => { if (this.inFlight === request) this.inFlight = undefined; },
      () => { if (this.inFlight === request) this.inFlight = undefined; },
    );
    return request;
  }
}
