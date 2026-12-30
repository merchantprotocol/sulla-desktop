// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { MediaProcessRunner } from '../../../../tools/video/MediaProcessRunner';
import { hostCommands } from './hostMedia';

const node = process.execPath;

describe('MediaProcessRunner', () => {
  // Story: Agents editing recordings get an error, never a hang, when a media binary stalls
  // Asked: 2026-12-29 · Source: Product Owner chat, "build a bunch of tools for video editing" + break-it cases
  // Catches: a silent stalled ffmpeg/whisper run that blocks the agent forever
  it('kills a run that produces no output and reports the inactivity', async() => {
    const started = Date.now();
    await expect(new MediaProcessRunner(hostCommands).run(node, ['-e', 'setTimeout(()=>{},30000)'], { inactivityMs: 1000 }))
      .rejects.toThrow(/No media progress/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  // Story: Long transcriptions finish even when the tool only reports progress on stderr
  // Asked: 2026-12-29 · Source: Product Owner brief to test-implementer (non-progress output keeps runs alive)
  // Catches: the watchdog killing whisper-cli/sulla-segment mid-run because it prints progress to stderr
  it('keeps a run alive while it keeps printing, and returns its output', async() => {
    const script = 'let n=0;const t=setInterval(()=>{process.stderr.write("tick\\n");if(++n==8){clearInterval(t);process.stdout.write("done")}},400)';
    const result = await new MediaProcessRunner(hostCommands).run(node, ['-e', script], { inactivityMs: 1000 });
    expect(result.stdout).toBe('done');
    expect(result.stderr).toContain('tick');
  });

  // Story: A missing media binary fails fast with the binary named, never a hang
  // Asked: 2026-12-29 · Source: Product Owner brief (break-it cases: never hangs)
  // Catches: a spawn failure being swallowed or turned into a silent success
  it('fails fast and names a missing binary', async() => {
    await expect(new MediaProcessRunner(hostCommands).run('/nonexistent/sulla-ffmpeg', []))
      .rejects.toThrow(/sulla-ffmpeg failed \(exit 127\)/);
  });

  // Story: Disk-full during an edit is reported as disk full
  // Asked: 2026-12-29 · Source: Product Owner brief (break-it: disk-full output)
  // Catches: a generic failure hiding the real cause
  it('reports disk full from stderr and failures with exit code', async() => {
    const runner = new MediaProcessRunner(hostCommands);
    await expect(runner.run(node, ['-e', 'console.error("No space left on device");process.exit(1)'])).rejects.toThrow(/disk full/);
    await expect(runner.run(node, ['-e', 'console.error("bad input");process.exit(3)'])).rejects.toThrow(/exit 3.*bad input/);
  });
});
