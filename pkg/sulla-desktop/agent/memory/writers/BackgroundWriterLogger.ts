// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WriterLogger } from './DomainWriterContracts';

/** Sink interface matching Desktop `Logging.background` (`info` and `warn`). */
export type BackgroundLogSink = WriterLogger;

/** Lazy factory producing a background log sink on first write. */
export type BackgroundLogSinkFactory = () => BackgroundLogSink | null | undefined;

interface DesktopLoggingLike {
  background?: {
    info?: (...args: unknown[]) => void;
    warn?: (...args: unknown[]) => void;
    log?:  (...args: unknown[]) => void;
  };
}

/**
 * Routes `[MemoryWriter]` lifecycle, batch, container, policy, and gate logs to
 * Desktop `background.log` (`Logging.background.info/warn`).
 *
 * Resolves the underlying sink lazily on first write and memoizes it on this
 * instance (zero module-level mutable state, zero static `@pkg/utils/logging`
 * import) so importing writer modules in pure Node unit tests never triggers
 * `Logging`'s top-level `fs.mkdirSync(paths.logs)` side effect.
 */
export class BackgroundWriterLogger implements WriterLogger {
  private readonly sinkFactory: BackgroundLogSinkFactory;
  private readonly fallbackSink: WriterLogger;
  private resolvedSink: WriterLogger | null = null;

  constructor(
    sinkFactory: BackgroundLogSinkFactory = BackgroundWriterLogger.loadDesktopBackgroundSink,
    fallbackSink: WriterLogger = BackgroundWriterLogger.createConsoleFallback(),
  ) {
    this.sinkFactory = sinkFactory;
    this.fallbackSink = fallbackSink;
  }

  info(...args: unknown[]): void {
    this.getSink().info(...args);
  }

  warn(...args: unknown[]): void {
    this.getSink().warn(...args);
  }

  private getSink(): WriterLogger {
    if (this.resolvedSink) return this.resolvedSink;
    try {
      const candidate = this.sinkFactory();
      if (candidate && typeof candidate.info === 'function' && typeof candidate.warn === 'function') {
        this.resolvedSink = candidate;
        return this.resolvedSink;
      }
    } catch {
      // Fall back cleanly when Desktop logging is unavailable (e.g., isolated Node tests).
    }
    this.resolvedSink = this.fallbackSink;
    return this.resolvedSink;
  }

  private static loadDesktopBackgroundSink(): BackgroundLogSink | null {
    if (typeof require !== 'function') return null;
    const loaded = require('../../../utils/logging') as { default?: DesktopLoggingLike } & DesktopLoggingLike;
    const logging = loaded?.default ?? loaded;
    const background = logging?.background;
    if (!background) return null;

    const infoFn = typeof background.info === 'function'
      ? (...args: unknown[]) => background.info!(...args)
      : typeof background.log === 'function'
        ? (...args: unknown[]) => background.log!(...args)
        : null;
    const warnFn = typeof background.warn === 'function'
      ? (...args: unknown[]) => background.warn!(...args)
      : infoFn;

    if (!infoFn || !warnFn) return null;
    return { info: infoFn, warn: warnFn };
  }

  private static createConsoleFallback(): WriterLogger {
    return {
      info: (...args: unknown[]) => console.info(...args),
      warn: (...args: unknown[]) => console.warn(...args),
    };
  }
}
