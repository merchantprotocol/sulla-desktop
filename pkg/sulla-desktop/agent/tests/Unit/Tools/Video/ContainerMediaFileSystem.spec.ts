// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { ContainerMediaFileSystem } from '../../../../tools/video/ContainerMediaFileSystem';

function fsWith(stdout: string, exitCode = 0, stderr = ''): ContainerMediaFileSystem {
  return new ContainerMediaFileSystem({ run: async() => ({ stdout, stderr, exitCode }) } as any);
}

describe('ContainerMediaFileSystem output parsing', () => {
  // Story: Video tools keep working when the container shell prints noise (profile banners) before the result
  // Asked: 2026-12-29 · Source: Product Owner review round (last-line JSON parse)
  // Catches: JSON.parse of the whole stdout failing on a banner line
  it('parses the last non-empty line as the result', async() => {
    const out = 'Welcome banner\n{"ok":false}\r\n{"ok":true,"value":"/work/a b 🎥.mp4"}\n\n';
    await expect(fsWith(out).resolve('x')).resolves.toBe('/work/a b 🎥.mp4');
  });

  // Story: Failures surface a clear error with the error code, never a JSON parse crash
  // Asked: 2026-12-29 · Source: Product Owner brief (break-it cases give clear errors)
  // Catches: lost ENOENT code/message from the container
  it('throws the container error message and code on ok:false', async() => {
    const out = 'noise\n{"ok":false,"code":"ENOENT","message":"no such file"}';
    await expect(fsWith(out, 1).stat('x')).rejects.toMatchObject({ message: 'no such file', code: 'ENOENT' });
  });

  // Story: Same, for garbage output
  // Asked: 2026-12-29 · Source: Product Owner brief
  // Catches: an unhelpful SyntaxError instead of stderr
  it('reports stderr when the output is not JSON', async() => {
    await expect(fsWith('not json', 1, 'node: command not found').stat('x')).rejects.toThrow('node: command not found');
  });
});
