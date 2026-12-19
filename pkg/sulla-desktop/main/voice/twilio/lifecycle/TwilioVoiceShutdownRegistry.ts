// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;

export type TwilioVoiceShutdownHandler = () => Promise<void>;

export interface TwilioVoiceShutdownSummary {
  total:     number;
  succeeded: number;
  failed:    number;
  timedOut:  boolean;
}

/**
 * Architecture-guard-compliant OOP registry of active Twilio voice bridge
 * teardown handlers invoked during Desktop shutdown or crash recovery.
 */
export class TwilioVoiceShutdownRegistry {
  private static instance: TwilioVoiceShutdownRegistry | null = null;
  private readonly handlers = new Map<string, TwilioVoiceShutdownHandler>();

  static getInstance(): TwilioVoiceShutdownRegistry {
    if (!TwilioVoiceShutdownRegistry.instance) {
      TwilioVoiceShutdownRegistry.instance = new TwilioVoiceShutdownRegistry();
    }
    return TwilioVoiceShutdownRegistry.instance;
  }

  static register(id: string, handler: TwilioVoiceShutdownHandler): () => void {
    return TwilioVoiceShutdownRegistry.getInstance().register(id, handler);
  }

  static unregister(id: string): void {
    TwilioVoiceShutdownRegistry.getInstance().unregister(id);
  }

  static shutdownAll(timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS): Promise<TwilioVoiceShutdownSummary> {
    return TwilioVoiceShutdownRegistry.getInstance().shutdownAll(timeoutMs);
  }

  register(id: string, handler: TwilioVoiceShutdownHandler): () => void {
    this.handlers.set(id, handler);
    return () => {
      if (this.handlers.get(id) === handler) {
        this.handlers.delete(id);
      }
    };
  }

  unregister(id: string): void {
    this.handlers.delete(id);
  }

  get size(): number {
    return this.handlers.size;
  }

  /**
   * Executes all registered teardown handlers in parallel within `timeoutMs`.
   * Never throws, and always clears registered handlers in `finally`.
   */
  async shutdownAll(timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS): Promise<TwilioVoiceShutdownSummary> {
    const entries = Array.from(this.handlers.entries());
    const total = entries.length;
    if (total === 0) {
      this.handlers.clear();
      return { total: 0, succeeded: 0, failed: 0, timedOut: false };
    }

    const effectiveTimeoutMs = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 0
      ? timeoutMs
      : DEFAULT_SHUTDOWN_TIMEOUT_MS;

    let succeeded = 0;
    let failed = 0;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const tasks = entries.map(([, handler]) =>
        Promise.resolve()
          .then(() => handler())
          .then(
            () => {
              if (!timedOut) succeeded += 1;
            },
            () => {
              if (!timedOut) failed += 1;
            },
          ),
      );

      await Promise.race([
        Promise.all(tasks),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, effectiveTimeoutMs);
        }),
      ]);

      return { total, succeeded, failed, timedOut };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      this.handlers.clear();
    }
  }
}
