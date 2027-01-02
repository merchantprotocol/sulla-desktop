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

  start(operation: (alreadyStarted: boolean) => Promise<void>): Promise<void> {
    if (this.inFlight) {
      this.rerunRequested = true;
      return this.inFlight;
    }
    const generation = this.generation;
    const wrapped = Promise.resolve().then(async() => {
      let alreadyStarted = this.started;
      do {
        this.rerunRequested = false;
        await operation(alreadyStarted);
        if (generation === this.generation) this.started = true;
        alreadyStarted = this.started;
      } while (this.rerunRequested && generation === this.generation);
    }).finally(() => { this.inFlight = null });
    this.inFlight = wrapped;
    return wrapped;
  }

  reset(): void {
    this.generation++;
    this.started = false;
    this.rerunRequested = false;
  }
}
