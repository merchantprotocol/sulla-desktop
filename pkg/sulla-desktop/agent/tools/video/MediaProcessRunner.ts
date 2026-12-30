// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { spawn, type ChildProcess } from 'node:child_process';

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
}

/** Runs media binaries without a shell and bounds both output and inactivity. */
export class MediaProcessRunner {
  async run(command: string, args: string[], options: ProcessOptions = {}): Promise<ProcessResult> {
    const maxOutputChars = options.maxOutputChars ?? 160_000;
    const inactivityMs = options.inactivityMs ?? 120_000;
    const timeoutMs = options.timeoutMs ?? 15 * 60_000;
    const actualArgs = options.progress ? ['-hide_banner', '-nostats', '-progress', 'pipe:1', ...args] : args;

    return new Promise((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(command, actualArgs, { cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
      } catch (error) {
        reject(new Error(`Could not start ${ command }: ${ error instanceof Error ? error.message : String(error) }`));
        return;
      }

      let stdout = '';
      let stderr = '';
      let lastProgressAt = Date.now();
      let done = false;
      let timedOut = false;
      const kill = (message: string) => {
        if (done) return;
        timedOut = true;
        child.kill('SIGKILL');
        done = true;
        clearInterval(watchdog);
        clearTimeout(deadline);
        reject(new Error(message));
      };
      const watchdog = setInterval(() => {
        if (Date.now() - lastProgressAt > inactivityMs) {
          kill(`No media progress for ${ Math.round(inactivityMs / 1000) } seconds; terminated ${ command }`);
        }
      }, 1_000);
      const deadline = setTimeout(() => kill(`${ command } exceeded the ${ Math.round(timeoutMs / 1000) } second time limit`), timeoutMs);
      const append = (current: string, chunk: Buffer): string => {
        const next = current + chunk.toString();
        return next.length > maxOutputChars ? next.slice(-maxOutputChars) : next;
      };

      child.on('error', error => {
        if (done) return;
        done = true;
        clearInterval(watchdog);
        clearTimeout(deadline);
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new Error(`Media runtime binary is unavailable: ${ command }; agent image too old; rebuild ghcr.io/praxeic/sulla-agent`));
        } else reject(new Error(`Could not start ${ command }: ${ error.message }`));
      });
      child.stdout?.on('data', chunk => {
        stdout = append(stdout, chunk);
        if (!options.progress || /(?:^|\n)(?:progress=|out_time_(?:us|ms)=)/.test(chunk.toString())) lastProgressAt = Date.now();
      });
      child.stderr?.on('data', chunk => {
        stderr = append(stderr, chunk);
        // Non-ffmpeg tools (whisper-cli, sulla-segment) report progress on stderr; any output counts as activity.
        if (!options.progress) lastProgressAt = Date.now();
      });
      child.on('close', code => {
        if (done || timedOut) return;
        done = true;
        clearInterval(watchdog);
        clearTimeout(deadline);
        if (code !== 0) {
          const message = /No space left on device|ENOSPC/i.test(stderr)
            ? `disk full while running ${ command }`
            : `${ command } failed${ code === null ? '' : ` (exit ${ code })` }: ${ stderr.trim() || stdout.trim() || 'no diagnostic output' }`;
          reject(new Error(message));
          return;
        }
        resolve({ stdout, stderr });
      });
    });
  }

  runFfmpeg(command: string, args: string[], options: Omit<ProcessOptions, 'progress'> = {}): Promise<ProcessResult> {
    return this.run(command, args, { ...options, progress: true, inactivityMs: options.inactivityMs ?? 120_000 });
  }
}
