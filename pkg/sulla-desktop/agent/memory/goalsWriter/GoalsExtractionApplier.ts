// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ValidatedGoalsExtractionItem } from './GoalsExtraction';

export interface GoalsExtractionApplyContext {
  readonly writerThreadId: string;
  readonly conversationId: string;
  readonly fromSeq: string;
  readonly toSeq: string;
}

export interface GoalsExtractionApplyResult {
  readonly ok: boolean;
  readonly appliedIds: readonly string[];
  readonly rejected: readonly { readonly itemIndex: number; readonly reason: string }[];
}

/** S2b implements this boundary with GoalsPolicy; S2a never imports the record/policy package. */
export interface GoalsExtractionApplier {
  /** False for the placeholder applier, which must not start the background lane. */
  readonly active: boolean;
  apply(items: readonly ValidatedGoalsExtractionItem[], context: GoalsExtractionApplyContext): Promise<GoalsExtractionApplyResult>;
}

/** Safe placeholder until S2b wires the real policy. It deliberately refuses success. */
export class NoopGoalsExtractionApplier implements GoalsExtractionApplier {
  readonly active = false;

  constructor(private readonly logger: Pick<Console, 'info'> = console) {}

  async apply(items: readonly ValidatedGoalsExtractionItem[], context: GoalsExtractionApplyContext): Promise<GoalsExtractionApplyResult> {
    this.logger.info(`[GoalsWriter] ${ JSON.stringify({
      event: 'noop_applier_refused',
      conversationId: context.conversationId,
      itemCount: items.length,
      fromSeq: context.fromSeq,
      toSeq: context.toSeq,
    }) }`);
    return { ok: false, appliedIds: [], rejected: [{ itemIndex: -1, reason: 'applier_not_wired' }] };
  }
}
