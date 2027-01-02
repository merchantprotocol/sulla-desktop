// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Coalesces Cloud startup and distinguishes a first start from a preference refresh. */
export class CloudLifecycleStartCoordinator {
  private started = false;
  private generation = 0;
  private rerunRequested = false;
  private inFlight: Promise<void> | null = null;
  private inFlightGeneration: number | null = null;

  start(operation: (alreadyStarted: boolean) => Promise<void>): Promise<void> {
    const generation = this.generation;
    if (this.inFlight && this.inFlightGeneration === generation) {
      this.rerunRequested = true;
      return this.inFlight;
    }
    const previous = this.inFlight;
    let settled = false;
    let wrapped!: Promise<void>;
    wrapped = (async() => {
      try {
        // A reset supersedes the old run, but keep its side effects serialized
        // before starting the next signed-in generation.
        if (previous) await previous.catch(() => undefined);
        if (generation !== this.generation) return;
        let alreadyStarted = this.started;
        let rerunRequestedBeforeFirstOperation = this.rerunRequested;
        do {
          this.rerunRequested = false;
          await operation(alreadyStarted);
          if (generation === this.generation) this.started = true;
          alreadyStarted = generation === this.generation && this.started;
          const rerunRequested = rerunRequestedBeforeFirstOperation || this.rerunRequested;
          rerunRequestedBeforeFirstOperation = false;
          if (!rerunRequested || generation !== this.generation) break;
        } while (true);
      } finally {
        settled = true;
        if (this.inFlight === wrapped) {
          this.inFlight = null;
          this.inFlightGeneration = null;
        }
      }
    })();
    if (!settled) {
      this.inFlight = wrapped;
      this.inFlightGeneration = generation;
    }
    return wrapped;
  }

  reset(): void {
    this.generation++;
    this.started = false;
    this.rerunRequested = false;
  }
}
