// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PlaybookTemplateContextBuilder } from './PlaybookTemplateContextBuilder.js';
import { TemplateResolver, type TemplateResolutionContext } from './TemplateResolver.js';
import type { WorkflowPlaybookState } from './types.js';

/** A response node rendered from its config and the playbook's node outputs. */
export interface ResponseNodeRender {
  nodeId:           string;
  /** The response text with every resolvable `{{...}}` reference filled in. */
  renderedResponse: string;
  /** The prompt an agent receives when the author opted into `respondWithAgent`. */
  prompt:           string;
  /** True only when the node config sets `respondWithAgent: true`. */
  respondWithAgent: boolean;
}

/**
 * Renders a `response` node deterministically.
 *
 * Runtimes use `renderedResponse` directly as the node output unless the node
 * opted into `respondWithAgent: true`. `render(playbook, nodeId)` works from a
 * checkpoint alone, so a runtime can re-render a pre-upgrade checkpoint whose
 * `pendingDecision` lacks `renderedResponse` instead of completing with `''`.
 */
export class ResponseNodeRenderer {
  constructor(
    private readonly templates: TemplateResolver = new TemplateResolver(),
    private readonly contexts: PlaybookTemplateContextBuilder = new PlaybookTemplateContextBuilder(),
  ) {}

  /** Render response node `nodeId`; undefined when the node is missing or not a response node. */
  render(playbook: WorkflowPlaybookState, nodeId: string): ResponseNodeRender | undefined {
    const node = playbook.definition.nodes.find(candidate => candidate.id === nodeId);
    if (!node || node.data.subtype !== 'response') return undefined;

    return this.renderConfig(nodeId, node.data.config || {}, this.contexts.forNode(playbook, nodeId));
  }

  /** Render with an already-built context (used by the playbook walker). */
  renderConfig(nodeId: string, config: Record<string, unknown>, context: TemplateResolutionContext): ResponseNodeRender {
    const rawTemplate = typeof config.responseTemplate === 'string' ? config.responseTemplate : '';
    const respondWithAgent = config.respondWithAgent === true;
    const upstream = context.upstreamOutputs.map(output => ({
      label: output.label,
      text:  this.templates.render(output.result),
    }));

    if (!rawTemplate.trim()) {
      const passthrough = upstream.length > 0
        ? upstream.map(output => output.text).join('\n\n')
        : this.templates.render(context.triggerPayload);

      return {
        nodeId,
        renderedResponse: passthrough,
        prompt:           `[Workflow Response Node]\nRespond to the user with the following:\n\n${ passthrough }`,
        respondWithAgent,
      };
    }

    const renderedResponse = this.templates.resolve(rawTemplate, context);
    // Upstream text the template already embeds is not repeated in the prompt.
    const extraContext = upstream
      .filter(output => output.text.trim() && !renderedResponse.includes(output.text.trim()))
      .map(output => `[${ output.label }]: ${ output.text }`)
      .join('\n\n');

    return {
      nodeId,
      renderedResponse,
      prompt: `[Workflow Response Node]\nYou need to respond to the user.\n\nInstruction: ${ renderedResponse }\n\n${ extraContext ? `Upstream context:\n${ extraContext }\n\n` : '' }Respond directly to the user based on the instruction above.`,
      respondWithAgent,
    };
  }
}
