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

describe('ContainerMediaFileSystem wavDuration', () => {
  // Story: transcribe reports the real clip duration
  // Asked: 2026-12-30 · Source: Jonathon live test of agent video tools (defect 1: transcript.duration 0.0008)
  // Catches: reading the data size at a fixed offset when ffmpeg writes a LIST chunk before "data"
  it('walks RIFF chunks past a LIST chunk to the data chunk', async() => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { hostFileSystem } = await import('./hostMedia');
    const dir = await mkdtemp(path.join(tmpdir(), 'wav-'));
    try {
      const chunk = (id: string, body: Buffer) => { const head = Buffer.alloc(8); head.write(id, 0, 'latin1'); head.writeUInt32LE(body.length, 4); return Buffer.concat([head, body]); };
      const fmt = Buffer.alloc(16);
      fmt.writeUInt16LE(1, 0); fmt.writeUInt16LE(1, 2); fmt.writeUInt32LE(16000, 4); fmt.writeUInt32LE(32000, 8); fmt.writeUInt16LE(2, 12); fmt.writeUInt16LE(16, 14);
      const body = Buffer.concat([Buffer.from('WAVE', 'latin1'), chunk('fmt ', fmt), chunk('LIST', Buffer.from('INFOISFT\x0e\x00\x00\x00Lavf59.27.100\x00', 'latin1')), chunk('data', Buffer.alloc(64000))]);
      const riff = Buffer.alloc(8); riff.write('RIFF', 0, 'latin1'); riff.writeUInt32LE(body.length, 4);
      const file = path.join(dir, 'audio.wav');
      await writeFile(file, Buffer.concat([riff, body]));
      await expect(hostFileSystem().wavDuration(file)).resolves.toBeCloseTo(2, 5);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Catches: a truncated WAV (declared data size past EOF) silently reporting a shorter, plausible duration
  it('rejects a data chunk that declares more bytes than the file holds', async() => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { hostFileSystem } = await import('./hostMedia');
    const dir = await mkdtemp(path.join(tmpdir(), 'wav-'));
    try {
      const fmt = Buffer.alloc(24);
      fmt.write('fmt ', 0, 'latin1'); fmt.writeUInt32LE(16, 4); fmt.writeUInt16LE(1, 8); fmt.writeUInt16LE(1, 10); fmt.writeUInt32LE(16000, 12); fmt.writeUInt32LE(32000, 16); fmt.writeUInt16LE(2, 20); fmt.writeUInt16LE(16, 22);
      const data = Buffer.alloc(8); data.write('data', 0, 'latin1'); data.writeUInt32LE(64000, 4);
      const file = path.join(dir, 'truncated.wav');
      await writeFile(file, Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVE', 'latin1'), fmt, data, Buffer.alloc(1000)]));
      await expect(hostFileSystem().wavDuration(file)).rejects.toThrow('truncated WAV data chunk');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
