// SPDX-License-Identifier: GPL-2.0-or-later

export interface TeamModelSummary {
  status: 'ready' | 'waiting' | 'blocked' | 'deferred';
  provider: string | null;
  model: string | null;
}

export interface TeamDirectoryEntry {
  id: string;
  slug: string;
  name: string;
  enabled: boolean;
  /** Published roster, preserving explicit references, wildcard and empty lists. */
  canCall: string[];
  costTier: 'low' | 'medium' | 'high' | null;
  whenToCall: string;
  type: string | null;
  modelSummary: TeamModelSummary;
  /** Indexed published version only; Teams never adopts an unrelated Files draft. */
  editVersionId?: string;
}
