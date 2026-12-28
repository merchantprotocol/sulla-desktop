// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LoopTemplateContext, TemplateResolutionContext } from './TemplateResolver.js';
import type { PlaybookNodeOutput, WorkflowPlaybookState } from './types.js';

/** Builds the `{{...}}` resolution context for a node from persisted playbook state alone. */
export class PlaybookTemplateContextBuilder {
  forNode(playbook: WorkflowPlaybookState, nodeId: string): TemplateResolutionContext {
    return {
      triggerPayload:  this.triggerPayload(playbook),
      nodeOutputs:     playbook.nodeOutputs,
      upstreamOutputs: this.upstreamOutputs(playbook, nodeId),
      loopContext:     this.loopContext(playbook, nodeId),
    };
  }

  /** Outputs of the nodes with an edge into `nodeId`, in edge order. */
  upstreamOutputs(playbook: WorkflowPlaybookState, nodeId: string): PlaybookNodeOutput[] {
    const outputs: PlaybookNodeOutput[] = [];
    for (const edge of playbook.definition.edges) {
      if (edge.target !== nodeId) continue;
      const output = playbook.nodeOutputs[edge.source];
      if (output) outputs.push(output);
    }

    return outputs;
  }

  /** The raw activation payload, falling back to the trigger node's output. */
  triggerPayload(playbook: WorkflowPlaybookState): unknown {
    return playbook.triggerInput
      ?? Object.values(playbook.nodeOutputs).find(output => output.category === 'trigger')?.result;
  }

  /** Loop variables when `nodeId` is inside an active for-each loop body. */
  loopContext(playbook: WorkflowPlaybookState, nodeId: string): LoopTemplateContext | undefined {
    if (!playbook.loopState) return undefined;

    for (const iterState of Object.values(playbook.loopState)) {
      if (iterState.bodyNodeIds.includes(nodeId) && iterState.currentItem) {
        return {
          index:       iterState.currentIteration,
          currentItem: iterState.currentItem,
        };
      }
    }

    return undefined;
  }
}
