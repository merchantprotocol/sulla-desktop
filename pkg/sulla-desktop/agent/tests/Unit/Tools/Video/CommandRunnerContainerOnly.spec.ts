// SPDX-License-Identifier: GPL-2.0-or-later
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { withAgentContainerRuntime } from '../../../../services/AgentContainerRuntimeRegistry';
import { runCommand } from '../../../../tools/util/CommandRunner';
import { MediaCommandRunner, VideoContainerExecutionError } from '../../../../tools/video/MediaCommandRunner';

const binding = { podId: 'agent-pod-9', subject: 'test-agent', jobId: 'job-9', deviceId: 'device-9', workspacePath: '/work' };

/** Stand-in for the sulla-runtime binary: records its argv, and sleeps when asked to. */
class RuntimeFixture {
  readonly directory = mkdtempSync(join(tmpdir(), 'video-container-only-'));
  readonly executablePath = join(this.directory, 'runtime');
  private readonly argvPath = join(this.directory, 'argv.txt');

  constructor() {
    writeFileSync(this.executablePath, `#!/bin/sh
printf '%s\\n' "$@" > '${ this.argvPath }'
case "$*" in *'sleep forever'*) exec /bin/sleep 10 ;; esac
printf 'ran'
`, { mode: 0o700 });
    chmodSync(this.executablePath, 0o700);
  }

  get argv(): string[] {
    try { return readFileSync(this.argvPath, 'utf8').trimEnd().split('\n'); } catch { return []; }
  }

  dispose(): void { rmSync(this.directory, { recursive: true, force: true }); }
}

describe('video tools run only in the agent container', () => {
  let runtime: RuntimeFixture;
  beforeEach(() => { runtime = new RuntimeFixture(); });
  afterEach(() => { runtime.dispose(); });

  // Story: Video editing never touches the host machine; with no agent container it fails closed
  // Asked: 2026-12-29 · Source: Product Owner review round (video tools run in the agent container)
  // Catches: a media command silently spawning on Jonathon's host when no container is bound
  it('returns exit 125 and spawns nothing on the host when no container runtime is bound', async() => {
    const result = await runCommand(runtime.executablePath, ['x'], { containerOnly: true, runtimePath: runtime.executablePath });
    expect(result).toMatchObject({ exitCode: 125, stderr: 'video tools run only inside an agent container' });
    expect(runtime.argv).toEqual([]);
  });

  // Story: Same as above, seen through the tools' own runner
  // Asked: 2026-12-29 · Source: Product Owner review round
  // Catches: the runner returning a result object instead of a clear error the tool can report
  it('MediaCommandRunner throws the container-required error with no runtime', async() => {
    await expect(new MediaCommandRunner().run('ffmpeg', ['-version'])).rejects.toBeInstanceOf(VideoContainerExecutionError);
    await expect(new MediaCommandRunner().run('ffmpeg', [])).rejects.toThrow('video tools run only inside an agent container');
  });

  // Story: Recording files with spaces/emoji in their paths are handled by the container command
  // Asked: 2026-12-29 · Source: Product Owner brief (break-it: spaces/emoji names)
  // Catches: an executable path or cwd with spaces being split by the shell
  it('quotes the executable and prefixes cd -- with the quoted cwd in the container', async() => {
    const result = await withAgentContainerRuntime(binding, () => runCommand(
      '/opt/my tools/ffmpeg', ['-i', 'a b 🎥.mp4'],
      { containerOnly: true, commandIsExecutable: true, cwd: '/work/My Recordings', runtimePath: runtime.executablePath },
    ));
    expect(result).toMatchObject({ exitCode: 0, stdout: 'ran' });
    expect(runtime.argv.slice(0, 6)).toEqual(['exec', '--', 'docker', 'exec', '-i', 'agent-pod-9']);
    expect(runtime.argv.slice(6, 8)).toEqual(['/bin/bash', '-lc']);
    // The script first puts the container's own `claude` launcher on PATH (#4839), then runs the command as given.
    expect(runtime.argv[8].endsWith("; cd -- '/work/My Recordings' && '/opt/my tools/ffmpeg' -i 'a b 🎥.mp4'")).toBe(true);
    expect(runtime.argv).toHaveLength(9);
  });

  // Story: Same as above for the explicitly requested VM path
  // Asked: 2026-12-29 · Source: Product Owner review round
  // Catches: cwd being ignored on the VM route
  it('prefixes cd -- on the VM route too', async() => {
    await runCommand('ffprobe', ['a.mp4'], { containerOnly: true, target: 'vm', cwd: '/mnt/data/a b', runtimePath: runtime.executablePath });
    expect(runtime.argv.at(-1)).toMatch(/; cd -- '\/mnt\/data\/a b' && ffprobe a\.mp4$/);
  });

  // Story: A stalled media run can be stopped, not left hanging
  // Asked: 2026-12-29 · Source: Product Owner brief (break-it: never hangs)
  // Catches: the inactivity watchdog's abort signal not killing the process
  it('kills the process and returns exit -1 when the signal aborts', async() => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    const result = await withAgentContainerRuntime(binding, () => runCommand(
      'sleep forever', [], { containerOnly: true, signal: controller.signal, timeoutMs: 20_000, runtimePath: runtime.executablePath },
    ));
    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain('[aborted]');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  // Story: Stopping a media run kills the ffmpeg process inside the container, not just the docker exec client
  // Asked: 2026-12-29 · Source: Opus review must-fix (in-container ffmpeg kill)
  // Catches: abort leaving an orphaned ffmpeg burning CPU/disk in the agent container
  it('wraps the command in its own process group and runs a pid-file kill on abort', async() => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const result = await withAgentContainerRuntime(binding, () => runCommand(
      'sleep forever', [], { containerOnly: true, terminateContainerCommandOnAbort: true, signal: controller.signal, timeoutMs: 20_000, runtimePath: runtime.executablePath },
    ));
    expect(result.exitCode).toBe(-1);
    // The last runtime call (the kill) is a bash -c script that signals the whole group; the earlier run used setsid.
    const killScript = runtime.argv.at(-1) ?? '';
    expect(killScript).toContain('kill -TERM -- "-$pid"');
    expect(killScript).toContain('kill -KILL -- "-$pid"');
    expect(runtime.argv).toContain('--noprofile');
  });
});
