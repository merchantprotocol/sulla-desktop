// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { CaptureSessionRepository } from './CaptureSessionRepository';
import { MediaValidationService } from './MediaValidationService';
import { ProbeService } from './ProbeService';

export class MediaCatalogService {
  constructor(
    private readonly validation = new MediaValidationService(),
    private readonly probes = new ProbeService(),
    private readonly sessions = new CaptureSessionRepository(),
  ) {}

  async listRecordings(root?: string, limit = 100, includeLegacy = true, includeEvents = false): Promise<Record<string, unknown>> {
    const recordings = await this.sessions.list(root || '/mnt/sulla-files/Recordings', limit, includeLegacy, includeEvents);
    return { ok: true, outputs: [], recordings, verification: { count: recordings.length, sort: 'startedAt desc, mtime desc, sessionId desc' }, warnings: [] };
  }

  async probe(input: string, allowInProgress = false): Promise<Record<string, unknown>> {
    const media = await this.validation.media(input, 'input', undefined, allowInProgress);
    const probe = await this.probes.inspect(media.path, true);
    return { ok: true, outputs: [], probe, verification: { duration: probe.duration, streams: probe.streams, container: probe.container, loudness: probe.loudness }, warnings: [] };
  }
}
