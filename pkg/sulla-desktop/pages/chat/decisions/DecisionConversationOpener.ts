// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { reactive } from 'vue';

import type { DecisionRecord } from '@pkg/shared/decisions';
import type { OwnerChatNavigationResult } from '@pkg/shared/ownerChatNavigation';

import { DecisionConversationTargetResolver } from './DecisionConversationTargetResolver';

export interface OwnerChatNavigator {
  open(conversationId: string, title: string): Promise<OwnerChatNavigationResult>;
}

/** Opens a decision's root chat in the owner window and keeps a visible reason when it cannot. */
export class DecisionConversationOpener {
  readonly state = reactive({
    openingDecisionId: null as string | null,
    errors: new Map<string, string>(),
  });

  constructor(
    private readonly navigator: OwnerChatNavigator,
    private readonly resolver: DecisionConversationTargetResolver = new DecisionConversationTargetResolver(),
  ) {}

  isOpening(record: DecisionRecord): boolean { return this.state.openingDecisionId === record.id }

  errorFor(record: DecisionRecord): string | undefined { return this.state.errors.get(record.id) }

  /** One in-flight request per decision, so a double click never asks the owner window twice. */
  async open(record: DecisionRecord): Promise<boolean> {
    if (this.state.openingDecisionId === record.id) return false;
    this.state.openingDecisionId = record.id;
    this.state.errors.delete(record.id);
    try {
      const result = await this.navigator.open(this.resolver.resolve(record), record.title);
      if (result.ok) return true;
      this.state.errors.set(record.id, this.describe(result.reason));
      return false;
    } finally {
      if (this.state.openingDecisionId === record.id) this.state.openingDecisionId = null;
    }
  }

  private describe(reason: 'missing' | 'archived' | 'failed'): string {
    if (reason === 'missing') return 'The original chat could not be opened: it was deleted or is missing from chat history.';
    if (reason === 'archived') return 'The original chat could not be opened: it has been archived.';
    return 'The original chat could not be opened.';
  }
}
