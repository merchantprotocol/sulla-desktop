// SPDX-License-Identifier: GPL-2.0-or-later
// Test helper (not a spec): runs the video services' commands on the CI host so unit tests can use real temp dirs.
// Production MediaCommandRunner is containerOnly and refuses the host; see MediaCommandRunner.spec.ts for that guarantee.
import { runCommand } from '../../../../tools/util/CommandRunner';
import { ContainerMediaFileSystem } from '../../../../tools/video/ContainerMediaFileSystem';
import type { MediaCommandRunner } from '../../../../tools/video/MediaCommandRunner';
import { MediaOutputService } from '../../../../tools/video/MediaOutputService';

export const hostCommands = {
  run: (command: string, args: string[], options: Record<string, unknown> = {}) =>
    runCommand(command, args, { ...options, commandIsExecutable: true } as any),
} as unknown as MediaCommandRunner;

export const hostFileSystem = () => new ContainerMediaFileSystem(hostCommands);
export const hostOutputService = (workingDirectory?: string) => new MediaOutputService(hostFileSystem(), workingDirectory);
