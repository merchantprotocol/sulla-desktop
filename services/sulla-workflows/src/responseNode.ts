// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { WorkflowPlaybookState } from '../../../packages/workflow-engine/src/types.js';

/**
 * A standalone workflow run has no live chat, so a response node's text has
 * no reader an Agent could talk to. Return the engine-rendered response so the
 * runner can complete the node without starting an Agent. Returns undefined
 * when the pending decision is not a response node, or the author opted into
 * an Agent-written response with `respondWithAgent: true`.
 */
export function deterministicResponse(pending: WorkflowPlaybookState['pendingDecision']): string | undefined {
  if (!pending || (pending.subtype as string) !== 'response') return undefined;
  if (pending.respondWithAgent === true) return undefined;
  return pending.renderedResponse ?? '';
}
