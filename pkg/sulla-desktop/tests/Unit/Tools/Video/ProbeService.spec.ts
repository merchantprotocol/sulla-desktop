// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { ProbeService } from '../../../../tools/video/ProbeService';

function probe(video: Record<string, unknown>) {
  const toolchain: any = { requireBinary: async() => '/bin/ffprobe' };
  const runner: any = { run: async() => ({ stdout: JSON.stringify({ format: { format_name: 'webm', duration: '10' }, streams: [{ index: 0, codec_type: 'video', codec_name: 'vp8', ...video }] }), stderr: '' }) };
  return new ProbeService(toolchain, runner).inspect('/x/a.webm', false);
}

describe('ProbeService frame rate', () => {
  // Story: Edits of browser-captured VFR WebM re-encode at a sane constant frame rate
  // Asked: 2026-12-29 · Source: Product Owner brief (video editing tools; VFR WebM with r_frame_rate 1000/1)
  // Catches: a 1000 fps nominal rate leaking into -r and producing a huge or broken output
  it('ignores bogus r_frame_rate 1000/1 and falls back to 30', async() => {
    const p = await probe({ avg_frame_rate: '0/0', r_frame_rate: '1000/1' });
    expect(p.streams[0].frameRate).toBe(30);
  });

  // Story: Normal clips keep their real frame rate
  // Asked: 2026-12-29 · Source: Product Owner brief (video editing tools)
  // Catches: the fallback overriding valid average rates
  it('uses avg_frame_rate when plausible, else r_frame_rate', async() => {
    expect((await probe({ avg_frame_rate: '30000/1001', r_frame_rate: '30/1' })).streams[0].frameRate).toBeCloseTo(29.97, 2);
    expect((await probe({ avg_frame_rate: '0/0', r_frame_rate: '25/1' })).streams[0].frameRate).toBe(25);
  });
});
