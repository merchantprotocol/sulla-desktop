// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { MultiDomainObservationReadRepository } from '../../database/repositories/MultiDomainObservationReadRepository';
import { MultiDomainObservationRecall } from './MultiDomainObservationRecall';
import { MultiDomainRecallEngine } from './MultiDomainRecallEngine';
import {
  MultiDomainObservationRecallSource,
  type MultiDomainObservationRecordReader,
  type MultiDomainRecallPriorityPolicy,
} from './MultiDomainObservationRecallSource';
import type { AuthorizedConversationSource, MultiDomainRecallOptions, RecallEmbedder, RecallScopeKey } from './RecallTypes';

export interface MultiDomainObservationRecallSettings {
  readonly scope: RecallScopeKey;
  readonly embedder: RecallEmbedder;
  /** Separate, independently authorized conversation lookup; null keeps recall memory-only. */
  readonly conversationSource?: AuthorizedConversationSource | null;
  readonly options?: MultiDomainRecallOptions;
  readonly priorityPolicy?: MultiDomainRecallPriorityPolicy;
}

/**
 * Builds a read-only recall over the multi-domain observation tables.
 * MultiDomainObservationRecallProvider retains one instance for the process and
 * the subconscious middleware invokes it as the automatic observation recall engine.
 */
export class MultiDomainObservationRecallFactory {
  constructor(private readonly reader: MultiDomainObservationRecordReader = new MultiDomainObservationReadRepository()) {}

  create(settings: MultiDomainObservationRecallSettings): MultiDomainObservationRecall {
    const source = new MultiDomainObservationRecallSource(this.reader, settings.priorityPolicy);
    const engine = new MultiDomainRecallEngine(
      source,
      settings.scope,
      settings.embedder,
      settings.conversationSource ?? null,
      settings.options ?? {},
    );
    return new MultiDomainObservationRecall(engine, source);
  }
}
