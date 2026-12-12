// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { V7ReplayReport } from './V7ReplaySink';
import { V7ReplayFixtureReader } from './V7ReplayFixtureReader';
import { V7OfflineReplayService, type V7ReplayRollbackResult } from './V7OfflineReplayService';

/**
 * Explicit offline entry point. Its only source is a bounded synthetic fixture
 * manifest and its injected service/sink; it has no live runtime discovery.
 */
export class V7ReplaySyntheticRunner {
  constructor(
    private readonly fixtureReader: V7ReplayFixtureReader,
    private readonly replayService: V7OfflineReplayService
  ) {}

  async replay(): Promise<V7ReplayReport> {
    const fixture = await this.fixtureReader.read();
    return this.replayService.replay(fixture.sourceFile, fixture.artifact);
  }

  async rollback(sourceSha256: string): Promise<V7ReplayRollbackResult> {
    return this.replayService.rollback(sourceSha256);
  }
}
