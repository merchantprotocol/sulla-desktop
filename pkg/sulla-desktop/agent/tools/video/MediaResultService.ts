// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { MediaOutputService } from './MediaOutputService';
import { ProbeService } from './ProbeService';

export class MediaResultService {
  constructor(
    private readonly probes = new ProbeService(),
    private readonly files = new MediaOutputService(),
  ) {}

  async output(file: string, checks: Record<string, unknown> = {}, warnings: string[] = [], signal?: AbortSignal): Promise<Record<string, unknown>> {
    const [probe, info] = await Promise.all([this.probes.inspect(file, true, signal), this.files.stat(file)]);
    return {
      ok: true,
      outputs: [file],
      verification: {
        duration: probe.duration,
        streams: probe.streams,
        resolution: probe.streams.find(stream => stream.type === 'video') ? `${ probe.streams.find(stream => stream.type === 'video')?.width }x${ probe.streams.find(stream => stream.type === 'video')?.height }` : undefined,
        codec: probe.streams.map(stream => stream.codec).filter(Boolean),
        size: info.size,
        loudness: probe.loudness,
        ...checks,
      },
      warnings,
    };
  }

  async outputs(files: string[], checks: Record<string, unknown> = {}, warnings: string[] = []): Promise<Record<string, unknown>> {
    const primary = files[0];
    if (!primary) return { ok: true, outputs: [], verification: checks, warnings };
    const result = await this.output(primary, checks, warnings);
    return { ...result, outputs: files };
  }
}
