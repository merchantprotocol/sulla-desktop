// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SullaSettingsModel } from '../database/models/SullaSettingsModel';
import {
  AGENT_TRANSCRIPT_CAP_GB_SETTING,
  AGENT_TRANSCRIPT_MAX_AGE_DAYS_SETTING,
  AgentTranscriptStorageSettingsNormalizer,
  type AgentTranscriptStorageSettings,
} from '@pkg/shared/storageRetentionSettingsContract';

/** The slice of SullaSettingsModel the reader needs; tests inject a fake. */
export interface TranscriptSettingsSource {
  readonly ready: boolean;
  get(property: string, defaultValue: unknown): Promise<unknown>;
}

export interface TranscriptStorageLimits {
  settings: AgentTranscriptStorageSettings;
  capBytes: number | null;
}

/**
 * Reads the cap and max age from the one Redis-backed settings store on every
 * retention run, so a save in Settings takes effect on the next run (within a
 * minute) with no restart. Every value passes through the shared normalizer.
 */
export class AgentTranscriptStorageSettingsReader {
  constructor(
    private readonly source: TranscriptSettingsSource = SullaSettingsModel as unknown as TranscriptSettingsSource,
    private readonly normalizer = new AgentTranscriptStorageSettingsNormalizer(),
  ) {}

  async read(): Promise<TranscriptStorageLimits> {
    const defaults = this.normalizer.defaults();
    let settings = defaults;
    // Before settings finish loading the model only has code defaults; those are the safe defaults here too.
    if (this.source.ready) {
      const [capGb, maxAgeDays] = await Promise.all([
        this.source.get(AGENT_TRANSCRIPT_CAP_GB_SETTING, defaults.agentTranscriptCapGb),
        this.source.get(AGENT_TRANSCRIPT_MAX_AGE_DAYS_SETTING, defaults.agentTranscriptMaxAgeDays),
      ]);
      settings = this.normalizer.normalize({ agentTranscriptCapGb: capGb, agentTranscriptMaxAgeDays: maxAgeDays });
    }
    return { settings, capBytes: this.normalizer.capBytes(settings.agentTranscriptCapGb) };
  }
}
