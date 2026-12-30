// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { MediaOutputService } from './MediaOutputService';
import { ProbeService, type MediaProbe } from './ProbeService';

export class MediaValidationService {
  constructor(private readonly files = new MediaOutputService(), private readonly probes = new ProbeService()) {}

  async media(input: unknown, label = 'input', expected?: 'video' | 'audio', allowInProgress = false): Promise<{ path: string; probe: MediaProbe }> {
    const file = await this.files.validateInput(input, label, allowInProgress);
    const probe = await this.probes.inspect(file, false);
    if (expected && !probe.streams.some(stream => stream.type === expected)) {
      throw new Error(`${ label } has no ${ expected } stream: ${ file }`);
    }
    return { path: file, probe };
  }

  duration(probe: MediaProbe, label = 'media'): number {
    if (!Number.isFinite(probe.duration) || probe.duration <= 0) throw new Error(`Could not determine ${ label } duration`);
    return probe.duration;
  }
}
