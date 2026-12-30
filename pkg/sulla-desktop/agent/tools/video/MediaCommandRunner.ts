// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { runCommand } from '../util/CommandRunner';

export const VIDEO_CONTAINER_REQUIRED = 'video tools run only inside an agent container';

export class VideoContainerExecutionError extends Error {
  readonly code = 'ERR_VIDEO_CONTAINER_REQUIRED';

  constructor() {
    super(VIDEO_CONTAINER_REQUIRED);
    this.name = 'VideoContainerExecutionError';
  }
}

export interface MediaCommandOptions {
  timeoutMs?: number;
  maxOutputChars?: number;
  stdin?: string;
  cwd?: string;
  signal?: AbortSignal;
  terminateVmCommandOnAbort?: boolean;
  target?: 'vm';
  onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void;
}

/** Forces media commands through CommandRunner's container boundary unless VM use was explicitly requested. */
export class MediaCommandRunner {
  constructor(private readonly target?: 'vm') {}

  async run(command: string, args: string[], options: MediaCommandOptions = {}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const result = await runCommand(command, args, {
      timeoutMs: options.timeoutMs,
      maxOutputChars: options.maxOutputChars,
      stdin: options.stdin,
      cwd: options.cwd,
      signal: options.signal,
      terminateVmCommandOnAbort: Boolean(options.terminateVmCommandOnAbort),
      onOutput: options.onOutput,
      target: options.target ?? this.target,
      containerOnly: true,
      terminateContainerCommandOnAbort: true,
      commandIsExecutable: true,
    });
    if (result.exitCode === 125 && result.stderr === VIDEO_CONTAINER_REQUIRED) throw new VideoContainerExecutionError();
    return result;
  }
}
