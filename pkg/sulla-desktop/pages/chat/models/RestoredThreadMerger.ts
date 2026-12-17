// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { LiveThreadStateMerge, type LiveThreadPageBoundary } from '@pkg/shared/LiveThreadStateMerge';

import type { ThreadState } from './Thread';

/**
 * Joins a stored copy of a thread (database or full history) with what the
 * chat holds live, by the same rule the store applies to an incomplete save
 * (see LiveThreadStateMerge): stored settings except every field the live chat
 * deliberately set; messages, queued sends, staged attachments and artifacts
 * merge by logical identity when available and otherwise by id, with live
 * removals kept removed and page boundaries respected.
 */
export class RestoredThreadMerger extends LiveThreadStateMerge<ThreadState> {
  /** The merged state is a whole thread: it is no longer partial. */
  override state(stored: ThreadState, live: ThreadState, pageBoundary?: LiveThreadPageBoundary): ThreadState {
    const { partialHistory: _partial, ...complete } = super.state(stored, live, pageBoundary);
    return complete;
  }
}
