// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

interface InFlightFill<T> {
  requestKey: string;
  promise:    Promise<T>;
}

export type SingleFlightOutcome<T> = { joined: boolean; result: T } | { busy: true };

/**
 * At most one website-login fill runs per browser tab. A concurrent request for
 * the same tab with the same request key (account + agent) joins the running
 * fill and gets its result, so the page is written once. A concurrent request
 * with a different key is reported busy. Sequential requests each run.
 */
export class TabFillSingleFlight<T> {
  private static processInstance: TabFillSingleFlight<unknown> | null = null;

  private readonly inFlight = new Map<string, InFlightFill<T>>();

  /**
   * One guard per main process, shared by the vault:autofill IPC handler and
   * the agent tool (which builds a handler per call), so both see the same tab.
   */
  static processWide<R>(): TabFillSingleFlight<R> {
    TabFillSingleFlight.processInstance ??= new TabFillSingleFlight<unknown>();
    return TabFillSingleFlight.processInstance as TabFillSingleFlight<R>;
  }

  async run(tabId: string, requestKey: string, work: () => Promise<T>): Promise<SingleFlightOutcome<T>> {
    const running = this.inFlight.get(tabId);
    if (running) {
      if (running.requestKey !== requestKey) return { busy: true };
      return { joined: true, result: await running.promise };
    }

    const promise = work();
    const entry: InFlightFill<T> = { requestKey, promise };
    this.inFlight.set(tabId, entry);
    try {
      return { joined: false, result: await promise };
    } finally {
      if (this.inFlight.get(tabId) === entry) this.inFlight.delete(tabId);
    }
  }
}
