// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as path from 'node:path';

import type { AgentContainerExecPort, GuestAtomicFileWriterPort } from './AgentWorkspaceGitStateRecorder';

/** Runs one guest command through the Sulla runtime and returns stdout. */
export type GuestCommandPort = (args: string[], input: string | undefined, timeoutMs: number) => Promise<string>;

/** `docker exec` inside the Sulla VM against a named agent container. */
export class GuestDockerContainerExec implements AgentContainerExecPort {
  constructor(private readonly guestCommand: GuestCommandPort) {}

  exec(containerName: string, args: string[], timeoutMs: number): Promise<string> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(containerName)) {
      return Promise.reject(new Error(`Refusing docker exec for invalid container name ${ containerName }`));
    }
    return this.guestCommand(['docker', 'exec', containerName, ...args], undefined, timeoutMs);
  }
}

/**
 * Replaces one file directly inside an existing directory under `root`. The
 * directory is opened with O_NOFOLLOW and must resolve to itself, the temp file
 * is created O_EXCL|O_NOFOLLOW beside the target, then renamed over it. It
 * never creates directories, so a removed workspace is not brought back.
 */
export class GuestAtomicFileWriter implements GuestAtomicFileWriterPort {
  private static readonly SCRIPT = [
    'import os, sys',
    'directory, name = sys.argv[1:]',
    'if os.path.realpath(directory) != directory: sys.exit(73)',
    'data = sys.stdin.buffer.read()',
    'dfd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)',
    'tmp = ".%s.%d.tmp" % (name, os.getpid())',
    'try:',
    ' fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=dfd)',
    ' try:',
    '  os.fchmod(fd, 0o644)',
    '  with os.fdopen(fd, "wb") as out:',
    '   out.write(data)',
    '   out.flush()',
    '   os.fsync(out.fileno())',
    '  os.rename(tmp, name, src_dir_fd=dfd, dst_dir_fd=dfd)',
    ' except BaseException:',
    '  try: os.unlink(tmp, dir_fd=dfd)',
    '  except FileNotFoundError: pass',
    '  raise',
    'finally:',
    ' os.close(dfd)',
  ].join('\n');

  constructor(private readonly guestCommand: GuestCommandPort, private readonly root: string, private readonly timeoutMs = 10_000) {}

  async replace(filePath: string, content: string): Promise<void> {
    const normalized = path.posix.normalize(filePath);
    const directory = path.posix.dirname(normalized);
    const name = path.posix.basename(normalized);
    if (normalized !== filePath || !directory.startsWith(`${ this.root }/`) || !/^[A-Za-z0-9._-]+$/.test(name) || name.startsWith('..')) {
      throw new Error(`Refusing guest write outside ${ this.root }: ${ filePath }`);
    }
    await this.guestCommand(['python3', '-c', GuestAtomicFileWriter.SCRIPT, directory, name], content, this.timeoutMs);
  }
}

/**
 * Marks an existing conversation-workspace directory as in use right before a launch reuses it:
 * bumps the directory's mtime and (re)writes `<hash>/.launch-lease`. The prune pass's guest
 * remover refuses any tree with something newer than its cutoff, so a reopen, parked resume or
 * restart recovery that races a sweep keeps its directory. A missing directory is left alone
 * (the launch creates it fresh); links are never followed.
 */
export class GuestWorkspaceLaunchLease {
  static readonly LEASE_FILE = '.launch-lease';

  private static readonly SCRIPT = [
    'import os, sys, time',
    'root, name, lease = sys.argv[1:]',
    'if os.path.realpath(root) != root: sys.exit(73)',
    'rfd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)',
    'try:',
    ' try:',
    '  hfd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=rfd)',
    ' except FileNotFoundError:',
    '  sys.exit(0)',
    ' try:',
    '  fd = os.open(lease, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600, dir_fd=hfd)',
    '  with os.fdopen(fd, "w") as out:',
    '   out.write("%d\\n" % int(time.time() * 1000))',
    '  os.utime(hfd)',
    ' finally:',
    '  os.close(hfd)',
    'finally:',
    ' os.close(rfd)',
  ].join('\n');

  constructor(private readonly guestCommand: GuestCommandPort, private readonly root: string, private readonly timeoutMs = 10_000) {}

  async touch(hash: string): Promise<void> {
    if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error(`Refusing launch lease for invalid workspace hash ${ hash }`);
    await this.guestCommand(['python3', '-c', GuestWorkspaceLaunchLease.SCRIPT, this.root, hash, GuestWorkspaceLaunchLease.LEASE_FILE], undefined, this.timeoutMs);
  }
}
