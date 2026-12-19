// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { RankedRecallCandidate } from './RecallCandidateRanker';
import { MEMORY_DOMAINS, type MemoryDomain } from './RecallTypes';

/**
 * A domain whose best matches are recalled whole instead of as short excerpts. Skills are procedures: an excerpt of
 * a skill is not usable, so the top 4 matched skills come back with their full body (capped at 3,500 characters per
 * skill to cover typical skill bodies and headers).
 */
export class RecallFullTextLane {
  static readonly SKILLS = new RecallFullTextLane('skills', 4, 3_500);

  constructor(
    readonly domain: MemoryDomain,
    readonly topCandidates: number,
    readonly textCharacters: number,
  ) {
    if (!MEMORY_DOMAINS.includes(domain)) throw new Error(`Unknown memory domain for a full-text lane: ${ domain }`);
    if (!Number.isInteger(topCandidates) || topCandidates < 0) throw new Error(`Invalid full-text lane size: ${ topCandidates }`);
    if (!Number.isInteger(textCharacters) || textCharacters <= 0) throw new Error(`Invalid full-text lane length: ${ textCharacters }`);
  }

  /** The domain's best matches, in ranked order (the ranker sorts each domain by score). */
  select(ranked: readonly RankedRecallCandidate[]): readonly RankedRecallCandidate[] {
    return ranked.slice(0, this.topCandidates);
  }
}
