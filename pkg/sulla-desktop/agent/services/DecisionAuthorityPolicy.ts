// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionAgentAction, DecisionAuthority, DecisionRecord } from '@pkg/shared/decisions';

export type { DecisionAgentAction } from '@pkg/shared/decisions';
export type DecisionAction = DecisionAgentAction;

/** Keeps action shape aligned with the decision kind; ancestry, not holder state, supplies the answer target. */
export class DecisionAuthorityPolicy {
  classify(record: Pick<DecisionRecord, 'kind' | 'questions' | 'payload'> & Partial<Pick<DecisionRecord, 'route'>>): DecisionAuthority {
    void record;
    return 'any';
  }

  allows(record: Pick<DecisionRecord, 'kind' | 'questions' | 'payload'> & Partial<Pick<DecisionRecord, 'route'>>,
    action: DecisionAction, actorKind: 'agent' | 'human'): boolean {
    void actorKind;
    return record.kind === 'approval'
      ? action === 'approve' || action === 'deny'
      : action === 'answer' || action === 'pass';
  }
}
