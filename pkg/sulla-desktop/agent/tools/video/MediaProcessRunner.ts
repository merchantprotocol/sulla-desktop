// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { MediaCommandRunner } from './MediaCommandRunner';

export interface ProcessResult {
  stdout: string;
  stderr: string;
}

export interface ProcessOptions {
  inactivityMs?: number;
  timeoutMs?: number;
  progress?: boolean;
  cwd?: string;
  maxOutputChars?: number;
  signal?: AbortSignal;
  terminateVmCommandOnAbort?: boolean;
}

/** Runs media binaries inside the caller's agent container and bounds output, inactivity and total runtime. */
export class MediaProcessRunner {
  constructor(private readonly commands = new MediaCommandRunner()) {}

  async run(command: string, args: string[], options: ProcessOptions = {}): Promise<ProcessResult> {
    const maxOutputChars = options.maxOutputChars ?? 160_000;
    const inactivityMs = options.inactivityMs ?? 120_000;
    const timeoutMs = options.timeoutMs ?? 15 * 60_000;
    const actualArgs = options.progress ? ['-hide_banner', '-nostats', '-progress', 'pipe:1', ...args] : args;
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    let lastActivityAt = Date.now();
    let inactivityError: string | undefined;
    const watchdog = setInterval(() => {
      if (Date.now() - lastActivityAt > inactivityMs && !inactivityError) {
        inactivityError = `No media progress for ${ Math.round(inactivityMs / 1000) } seconds; terminated ${ command }`;
        controller.abort();
      }
    }, 1_000);

    try {
      const result = await this.commands.run(command, actualArgs, {
        cwd: options.cwd,
        timeoutMs,
        maxOutputChars,
        signal,
        terminateVmCommandOnAbort: options.terminateVmCommandOnAbort ?? Boolean(options.signal),
        onOutput: () => { lastActivityAt = Date.now(); },
      });
      if (options.signal?.aborted) {
        const reason = options.signal.reason;
        const message = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '';
        throw new Error(message || 'Action cancelled; media process terminated.');
      }
      if (inactivityError) throw new Error(inactivityError);
      if (result.exitCode !== 0) {
        if (result.exitCode === -1) throw new Error(`${ command } exceeded the ${ Math.round(timeoutMs / 1000) } second time limit`);
        const message = /No space left on device|ENOSPC/i.test(result.stderr)
          ? `disk full while running ${ command }`
          : `${ command } failed${ result.exitCode === null ? '' : ` (exit ${ result.exitCode })` }: ${ result.stderr.trim() || result.stdout.trim() || 'no diagnostic output' }`;
        throw new Error(message);
      }
      return { stdout: result.stdout, stderr: result.stderr };
    } finally {
      clearInterval(watchdog);
    }
  }

  runFfmpeg(command: string, args: string[], options: Omit<ProcessOptions, 'progress'> = {}): Promise<ProcessResult> {
    return this.run(command, args, { ...options, progress: true, inactivityMs: options.inactivityMs ?? 120_000 });
  }
}
