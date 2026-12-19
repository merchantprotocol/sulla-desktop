// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface PreviewMountClock {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * Mounts a preview guest as soon as it is wanted, but keeps it alive for a grace
 * period after it stops being wanted (scrolled out of view, tab hidden). A quick
 * scroll past or tab switch keeps the guest's interactive state instead of
 * reloading it; a guest left off-screen still unmounts and frees its renderer.
 */
export class PreviewMountHysteresis {
  private mounted = false;
  private unmountTimer: unknown;

  constructor(
    private readonly graceMs: number,
    private readonly clock: PreviewMountClock,
    private readonly onChange: (mounted: boolean) => void,
  ) {}

  update(wanted: boolean): void {
    if (wanted) {
      this.cancelUnmount();
      this.set(true);
      return;
    }
    if (!this.mounted || this.unmountTimer !== undefined) return;
    this.unmountTimer = this.clock.setTimeout(() => {
      this.unmountTimer = undefined;
      this.set(false);
    }, this.graceMs);
  }

  dispose(): void {
    this.cancelUnmount();
  }

  private cancelUnmount(): void {
    if (this.unmountTimer === undefined) return;
    this.clock.clearTimeout(this.unmountTimer);
    this.unmountTimer = undefined;
  }

  private set(mounted: boolean): void {
    if (this.mounted === mounted) return;
    this.mounted = mounted;
    this.onChange(mounted);
  }
}
