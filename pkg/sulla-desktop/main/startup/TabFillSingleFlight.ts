// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

type SettledFill<T> = { timedOut: false; result: T } | { timedOut: true };

interface InFlightFill<T> {
  requestKey: string;
  settled:    Promise<SettledFill<T>>;
}

export type SingleFlightOutcome<T> = { joined: boolean; result: T } | { busy: true } | { timedOut: true };

export interface TabFillSingleFlightOptions {
  /** Upper bound on one fill, including every caller that joined it. */
  deadlineMs?: number;
}

/** Default bound on one website-login fill (vault prepare + page write). */
export const DEFAULT_TAB_FILL_DEADLINE_MS = 20_000;

/**
 * At most one website-login fill runs per browser tab. A concurrent request for
 * the same tab with the same request key (account + agent) joins the running
 * fill and gets its result, so the page is written once. A concurrent request
 * with a different key is reported busy. Sequential requests each run.
 *
 * Every fill has a deadline. When it passes, the fill's caller and every caller
 * that joined it get `timedOut`, the tab's slot is freed, and the work's abort
 * signal fires so the fill stops before any later page write.
 */
export class TabFillSingleFlight<T> {
  private static processInstance: TabFillSingleFlight<unknown> | null = null;

  private readonly inFlight = new Map<string, InFlightFill<T>>();
  private readonly deadlineMs: number;

  constructor(options: TabFillSingleFlightOptions = {}) {
    this.deadlineMs = options.deadlineMs ?? DEFAULT_TAB_FILL_DEADLINE_MS;
  }

  /**
   * One guard per main process, shared by the vault:autofill IPC handler and
   * the agent tool (which builds a handler per call), so both see the same tab.
   */
  static processWide<R>(): TabFillSingleFlight<R> {
    TabFillSingleFlight.processInstance ??= new TabFillSingleFlight<unknown>();
    return TabFillSingleFlight.processInstance as TabFillSingleFlight<R>;
  }

  async run(tabId: string, requestKey: string, work: (signal: AbortSignal, expiresAt: number) => Promise<T>): Promise<SingleFlightOutcome<T>> {
    const running = this.inFlight.get(tabId);
    if (running) {
      if (running.requestKey !== requestKey) return { busy: true };
      const joined = await running.settled;
      return joined.timedOut ? { timedOut: true } : { joined: true, result: joined.result };
    }

    const abort = new AbortController();
    const expiresAt = Date.now() + this.deadlineMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<SettledFill<T>>((resolve) => {
      timer = setTimeout(() => {
        abort.abort();
        resolve({ timedOut: true });
      }, this.deadlineMs);
    });
    const finished = Promise.resolve()
      .then(() => work(abort.signal, expiresAt))
      .then(result => ({ timedOut: false as const, result }));
    const entry: InFlightFill<T> = { requestKey, settled: Promise.race([finished, deadline]) };
    this.inFlight.set(tabId, entry);
    try {
      const settled = await entry.settled;
      return settled.timedOut ? { timedOut: true } : { joined: false, result: settled.result };
    } finally {
      clearTimeout(timer);
      if (this.inFlight.get(tabId) === entry) this.inFlight.delete(tabId);
      // A fill that settles after its deadline has nobody waiting; keep its rejection quiet.
      finished.catch(() => undefined);
    }
  }
}
