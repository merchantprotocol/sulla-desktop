// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ResponseNodeRenderer } from '../../../packages/workflow-engine/src/ResponseNodeRenderer.js';
import type { WorkflowPlaybookState } from '../../../packages/workflow-engine/src/types.js';

/** How the runner answers a pending `response` decision. */
export type StandaloneResponseDecision =
  | { readonly mode: 'not_response' }
  /** Complete the node with `text`; never start an Agent and never quota-screen it. */
  | { readonly mode: 'deterministic'; readonly nodeId: string; readonly text: string; readonly reRendered: boolean }
  /** The author opted into `respondWithAgent: true`; an Agent writes the reply. */
  | { readonly mode: 'agent'; readonly nodeId: string };

/**
 * Standalone (scheduled, service-run) response nodes (PLAN W1; supersedes the
 * free `deterministicResponse` helper from #4554).
 *
 * - `pendingDecision.subtype === 'response'` and `respondWithAgent !== true`
 *   → complete deterministically with `renderedResponse`; no Agent is spawned.
 * - A pre-upgrade checkpoint has no `renderedResponse`: re-render from the node
 *   config + `nodeOutputs` with ResponseNodeRenderer (never `?? ''`).
 * - `respondWithAgent` is read from the decision, falling back to the node
 *   config for pre-upgrade checkpoints that lack the field.
 */
export class StandaloneResponsePolicy {
  constructor(private readonly renderer: ResponseNodeRenderer = new ResponseNodeRenderer()) {}

  decide(playbook: WorkflowPlaybookState): StandaloneResponseDecision {
    const decision = playbook.pendingDecision;
    if (!decision || decision.subtype !== 'response') return { mode: 'not_response' };

    const { nodeId } = decision;
    if (this.respondsWithAgent(playbook, nodeId, decision.respondWithAgent)) return { mode: 'agent', nodeId };

    if (typeof decision.renderedResponse === 'string') {
      return { mode: 'deterministic', nodeId, text: decision.renderedResponse, reRendered: false };
    }

    const rendered = this.renderer.render(playbook, nodeId);
    if (!rendered) {
      throw new Error(`Response node "${ nodeId }" cannot be rendered: it is missing from the workflow definition or is not a response node.`);
    }

    return { mode: 'deterministic', nodeId, text: rendered.renderedResponse, reRendered: true };
  }

  private respondsWithAgent(playbook: WorkflowPlaybookState, nodeId: string, fromDecision: boolean | undefined): boolean {
    if (typeof fromDecision === 'boolean') return fromDecision;
    const node = playbook.definition.nodes.find(candidate => candidate.id === nodeId);

    return node?.data.config?.respondWithAgent === true;
  }
}
