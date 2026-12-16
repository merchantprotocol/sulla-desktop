// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Portions Copyright SUSE LLC and the Rancher Desktop contributors, licensed under
// the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// Modifications Copyright (c) 2025-2026 Merchant Protocol LLC, licensed under the
// GPL-2.0-or-later (LICENSE).
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Logging is a helper class to manage log files; they can be viewed in the
 * Troubleshooting tab in the UI.
 *
 * Usage:
 *
 * import Logging from '.../logging';
 *
 * // Logs are compatible with console.log():
 * const console = Logging.topic;
 * console.log('Normal logging');
 * console.debug('Debug only logging');
 *
 * // It's also possible to use log streams directly:
 * Logging.topic.stream.write(...);
 *
 * // We can also handle logs directly from their path:
 * fs.readFile(Logging.topic.path, ...);
 */

import { Console } from 'console';
import fs from 'fs';
import path from 'path';
import stream from 'stream';

import paths from '@pkg/utils/paths';
import {
  ApplicationDiagnosticLogFileWriter,
  DiagnosticLogSegmentRotator,
  DiagnosticLogWriteStream,
} from './DiagnosticLogFileWriter';
import { LogFileRotator } from './LogFileRotator';

type consoleKey = 'log' | 'error' | 'info' | 'warn';
type logLevel = 'debug' | 'info';

let LOG_LEVEL: logLevel = 'debug';

export function setLogLevel(level: logLevel): void {
  LOG_LEVEL = level;
}

export class Log {
  private static readonly TOPIC_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

  /** The file topic this process writes for a requested topic name. */
  static effectiveTopic(topic: string): string {
    return process.type === 'renderer' ? `${ topic }-renderer` : topic;
  }

  /** True when `new Log(topic)` would accept the topic name. */
  static isValidTopic(topic: unknown): topic is string {
    return typeof topic === 'string' && Log.TOPIC_PATTERN.test(Log.effectiveTopic(topic));
  }

  constructor(topic: string, directory = paths.logs) {
    if (!Log.isValidTopic(topic)) {
      throw new Error('Invalid diagnostic log topic');
    }
    topic = Log.effectiveTopic(topic);
    this.path = path.join(directory, `${ topic }.log`);
    this.reopen();
  }

  /** The path to the log file. */
  readonly path: string;

  /** A stream to write to the log file. */
  get stream(): stream.Writable {
    return this.realStream;
  }

  /** The underlying console stream. */
  protected console!: Console;

  protected realStream!: DiagnosticLogWriteStream;

  /**
   * Reopen the logs; this is necessary after a factory reset because the files
   * would have been deleted from under us (so reopening ensures any new logs
   * are readable).
   * @note This is only used during E2E tests where we do a factory reset.
   */
  protected reopen(mode = 'a') {
    void mode;
    // The writer keeps one descriptor open; re-opening drops it so the next
    // write lands in the current path (after startup rotation or factory reset).
    if (this.realStream) {
      this.realStream.reopen();
    } else {
      this.realStream = new DiagnosticLogWriteStream(new ApplicationDiagnosticLogFileWriter(this.path));
      if (process.env.NODE_ENV === 'test' && (process.env.SULLA_TEST ?? '').includes('e2e')) {
        this.console = globalThis.console;
      } else {
        this.console = new Console(this.stream);
      }
    }

    // Write a session separator so log sessions are distinguishable
    this.realStream.write(`\n${ '='.repeat(80) }\n=== SESSION START: ${ new Date().toISOString() } (PID ${ process.pid }) ===\n${ '='.repeat(80) }\n`);
  }

  /** Legacy compatibility handle; childProcess pipes output through this Writable. */
  get fdStream(): Promise<stream.Writable> {
    return Promise.resolve(this.stream);
  }

  /** Print a log message to the log file; appends a new line as appropriate. */
  log(message: any, ...optionalParameters: any[]) {
    this.logWithDate('log', message, optionalParameters);
  }

  /** Print a log message to the log file; appends a new line as appropriate. */
  error(message: any, ...optionalParameters: any[]) {
    this.logWithDate('error', message, optionalParameters);
  }

  /** Print a log message to the log file; appends a new line as appropriate. */
  info(message: any, ...optionalParameters: any[]) {
    this.logWithDate('info', message, optionalParameters);
  }

  /** Print a log message to the log file; appends a new line as appropriate. */
  warn(message: any, ...optionalParameters: any[]) {
    this.logWithDate('warn', message, optionalParameters);
  }

  /**
   * Log with the given arguments, but only if debug logging is enabled.
   */
  debug(data: any, ...args: any[]) {
    if (LOG_LEVEL === 'debug') {
      this.log(data, ...args);
    }
  }

  /**
   * Log a description and an exception.  If running in development or in test,
   * include the exception logs.  This is useful for exceptions that are
   * somewhat expected, but can occasionally be relevant.
   */
  debugE(message: string, exception: any) {
    if (process.env.SULLA_TEST || process.env.NODE_ENV !== 'production') {
      this.debug(message, exception);
    } else {
      this.debug(`${ message } ${ exception }`);
    }
  }

  protected logWithDate(method: consoleKey, message: any, optionalParameters: any[]) {
    this.console[method](`%s: ${ message }`, new Date().toISOString(), ...optionalParameters);
  }

  async sync() {
    await new Promise<void>(resolve => this.stream.write('', () => resolve()));
    this.realStream.sync();
  }
}

type Module = Record<string, Log>;

const logs = new Map<string, Log>();

// We export a Proxy, so that we can catch all accesses to any properties, and
// dynamically create a new log as necessary.  All property accesses on the
// Proxy get shunted to the `get()` method, which can handle it similar to
// Ruby's method_missing.
export default new Proxy<Module>({}, {
  get: (target, prop, receiver) => {
    // Symbols and names that are not valid topics ('__esModule', '$$typeof',
    // '__v_skip', ...) are probes from module interop and frameworks, not log
    // requests: answer them like a plain object instead of creating a Log.
    if (!Log.isValidTopic(prop)) {
      return Reflect.get(target, prop, receiver);
    }

    if (!logs.has(prop)) {
      logs.set(prop, new Log(prop));
    }

    return logs.get(prop);
  },
});

/**
 * Maximum size of a retained previous-run log file for topics outside the
 * S5 allowlist (500KB, unchanged from before S5).
 */
const MAX_LOG_SIZE = 500 * 1024;

/**
 * Rotate logs at startup. Allowlisted application topics move into segments
 * that DiagnosticLogExpiryTask ages out (14 days / 512 MiB); every other topic
 * keeps its existing bounded five-run history.
 *
 * Should only be run once we are certain that this is the only instance
 * of Sulla Desktop running on the system.
 */
export function clearLoggingDirectory(): void {
  if ((process.env.SULLA_TEST ?? '').includes('e2e') || process.type !== 'browser') {
    return;
  }
  new DiagnosticLogSegmentRotator(fs).rotateDirectory(paths.logs);
  new LogFileRotator(fs, 5, MAX_LOG_SIZE, name => !ApplicationDiagnosticLogFileWriter.isApplicationLog(name)).rotateDirectory(paths.logs);
  reopenLogs();
}

export function reopenLogs() {
  for (const log of logs.values()) {
    log['reopen']('a');
    // Trigger making the stream (by passing it to `Array.of()` and ignoring the
    // result).
    Array.of(log.fdStream);
  }
}

fs.mkdirSync(paths.logs, { recursive: true });
