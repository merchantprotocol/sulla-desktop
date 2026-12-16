// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';

import type { WorkflowPlaybookState } from '../../workflow/types';

export class RestartFromCheckpointWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const { executionId, nodeId, workflowId } = input;

    if (!executionId && !workflowId) {
      return {
        successBoolean: false,
        responseString: 'Either executionId or workflowId is required. Use workflowId to see recent executions, or executionId + nodeId to restart from a specific checkpoint.',
      };
    }

    if (executionId && nodeId) {
      try {
        const { getWorkflowManagerClient } = await import('../../services/WorkflowManagerClient');
        const manager = getWorkflowManagerClient();
        if (await manager.isHealthy(true)) {
          const launched = await manager.request('POST', `/v1/runs/${ encodeURIComponent(executionId) }/restart`, { nodeId });
          return {
            successBoolean: true,
            responseString: JSON.stringify({ ...launched as object, status: (launched as any)?.queued ? 'queued' : 'restarted-by-workflow-manager' }, null, 2),
          };
        }
        manager.logFallback('restart_from_checkpoint');
      } catch (error) {
        return {
          successBoolean: false,
          responseString: `Workflow manager refused the restart: ${ error instanceof Error ? error.message : String(error) }`,
        };
      }
    }

    const { WorkflowCheckpointModel } = await import('../../database/models/WorkflowCheckpointModel');

    // If only workflowId provided, list recent executions with their checkpoints
    if (!executionId) {
      const recentExecs = await WorkflowCheckpointModel.recentExecutions(workflowId, 5);

      if (recentExecs.length === 0) {
        return {
          successBoolean: false,
          responseString: `No checkpoints found for workflow "${ workflowId }". The workflow must have been executed at least once with checkpointing enabled.`,
        };
      }

      const execList = recentExecs.map((cp: any) => {
        const attrs = cp.attributes;
        return `  - executionId: ${ attrs.execution_id }\n    lastNode: ${ attrs.node_label } (${ attrs.node_id })\n    sequence: ${ attrs.sequence }\n    at: ${ attrs.created_at }`;
      }).join('\n');

      return {
        successBoolean: true,
        responseString: `Recent executions for workflow "${ workflowId }":\n${ execList }\n\nTo restart, call again with executionId and nodeId.`,
      };
    }

    // If no nodeId, list all checkpoints for this execution
    if (!nodeId) {
      const checkpoints = await WorkflowCheckpointModel.findByExecution(executionId);

      if (checkpoints.length === 0) {
        return {
          successBoolean: false,
          responseString: `No checkpoints found for execution "${ executionId }".`,
        };
      }

      const cpList = checkpoints.map((cp: any) => {
        const attrs = cp.attributes;
        return `  ${ attrs.sequence }. ${ attrs.node_label } (${ attrs.node_id }) — ${ attrs.node_subtype }`;
      }).join('\n');

      return {
        successBoolean: true,
        responseString: `Checkpoints for execution "${ executionId }":\n${ cpList }\n\nTo restart from a node, call again with nodeId set to the node you want to restart FROM.`,
      };
    }

    // Restart is stateful: the rebuilt playbook must be attached to a graph
    // that will actually execute it. CLI callers are bound to a detached
    // graph by chatCompletionsServer; fail closed if another caller forgets
    // to provide one instead of returning a fabricated restart id.
    if (!this.state) {
      return {
        successBoolean: false,
        responseString: 'No agent state available. Restart must run through an agent loop or the stateful Sulla CLI dispatcher.',
      };
    }

    // Restart from a specific node — load the checkpoint BEFORE that node
    let beforeCheckpoint = await WorkflowCheckpointModel.findCheckpointBefore(executionId, nodeId);

    // A failed/unrun frontier node has no checkpoint of its own, so the model
    // cannot locate a predecessor by target sequence. In that case the latest
    // saved playbook state is the valid predecessor when it names the target
    // in currentNodeIds (the exact post-merge core-dreaming recovery shape).
    if (!beforeCheckpoint) {
      const checkpoints = await WorkflowCheckpointModel.findByExecution(executionId);
      const latest = checkpoints[checkpoints.length - 1];
      const latestState = latest?.attributes.playbook_state as unknown as WorkflowPlaybookState | undefined;
      if (latest && latestState?.currentNodeIds?.includes(nodeId)) {
        beforeCheckpoint = latest;
      }
    }

    // If no checkpoint before (node is first), use the node's own checkpoint but reset it
    let checkpointToUse = beforeCheckpoint;
    if (!checkpointToUse) {
      // Try the node's own checkpoint — we'll rebuild state to just before it
      const nodeCheckpoint = await WorkflowCheckpointModel.findByNode(executionId, nodeId);
      if (!nodeCheckpoint) {
        return {
          successBoolean: false,
          responseString: `Node "${ nodeId }" not found in execution "${ executionId }". List checkpoints first to see available nodes.`,
        };
      }
      checkpointToUse = nodeCheckpoint;
    }

    const savedState = checkpointToUse.attributes.playbook_state as unknown as WorkflowPlaybookState;
    if (!savedState?.definition) {
      return {
        successBoolean: false,
        responseString: `Checkpoint state is corrupted for execution "${ executionId }".`,
      };
    }

    // Rebuild the playbook state: keep everything up to (but not including) the target node
    const rebuiltState: WorkflowPlaybookState = {
      ...savedState,
      // Generate a new execution ID so we don't collide with the old one
      executionId:     `${ savedState.executionId }-restart-${ Date.now() }`,
      status:          'running',
      nodeOutputs:     savedState.nodeOutputs ?? {},
      completedAt:     undefined,
      error:           undefined,
      pendingDecision: undefined,
    };

    // If we used the "before" checkpoint, the target node hasn't run yet — it's in the frontier
    if (beforeCheckpoint) {
      // The saved state already has the correct frontier (nodes after the checkpoint node)
      // We need to make sure our target nodeId is in currentNodeIds
      if (!rebuiltState.currentNodeIds.includes(nodeId)) {
        rebuiltState.currentNodeIds = [nodeId, ...rebuiltState.currentNodeIds];
      }
      // Remove the target node from completed if it was there
      rebuiltState.completedNodeIds = rebuiltState.completedNodeIds.filter(id => id !== nodeId);
      delete rebuiltState.nodeOutputs[nodeId];
    } else {
      // We're restarting from the first node — reset to initial frontier
      // Remove the target node from completed and put it back in currentNodeIds
      rebuiltState.completedNodeIds = rebuiltState.completedNodeIds.filter(id => id !== nodeId);
      delete rebuiltState.nodeOutputs[nodeId];
      if (!rebuiltState.currentNodeIds.includes(nodeId)) {
        rebuiltState.currentNodeIds = [nodeId];
      }
    }

    // Persist before claiming success. PlaybookController updates an existing
    // execution row; without this insert a restart can run yet remain absent
    // from workflow history and the concurrent-run guard.
    try {
      const { WorkflowExecutionModel } = await import('../../database/models/WorkflowExecutionModel');
      const { getWorkflowRegistry } = await import('../../workflow/WorkflowRegistry');
      const currentDefinition = await getWorkflowRegistry().loadWorkflow(savedState.workflowId);
      if (savedState.definition.preflight !== undefined || currentDefinition?.preflight !== undefined) {
        throw new Error('Preflight workflows require a fresh run; checkpoint replay is disabled.');
      }
      const { workflowConcurrencyLimit } = await import('../../workflow/workflowConcurrency');
      const admissionDefinition = currentDefinition ?? savedState.definition;
      const maxConcurrentRuns = workflowConcurrencyLimit(admissionDefinition);
      rebuiltState.definition = { ...rebuiltState.definition, maxConcurrentRuns };
      const abort = (this.state as any)?.metadata?.options?.abort;
      const admissionSignal = typeof abort?.addEventListener === 'function'
        ? abort as AbortSignal
        : typeof abort?.signal?.addEventListener === 'function' ? abort.signal as AbortSignal : undefined;
      await WorkflowExecutionModel.admit({
        executionId:  rebuiltState.executionId,
        workflowId:   savedState.workflowId,
        workflowName: savedState.definition.name,
        workflowSlug: savedState.workflowId,
        autoRestart: admissionDefinition.auto_restart !== false && maxConcurrentRuns > 1,
      }, { maxConcurrentRuns, supersedesExecutionId: executionId, signal: admissionSignal });
    } catch (err) {
      return {
        successBoolean: false,
        responseString: `Failed to persist restarted execution: ${ err instanceof Error ? err.message : String(err) }`,
      };
    }

    // Load the rebuilt state into the agent's metadata.
    this.state.metadata = this.state.metadata ?? {};
    this.state.metadata.activeWorkflow = rebuiltState;

    const nodeLabel = checkpointToUse.attributes.node_label || nodeId;
    console.log(`[RestartFromCheckpoint] Restarting workflow "${ savedState.definition.name }" from node "${ nodeLabel }" — new executionId=${ rebuiltState.executionId }`);

    return {
      successBoolean: true,
      responseString: JSON.stringify({
        executionId:      rebuiltState.executionId,
        originalExecId:   savedState.executionId,
        workflowId:       savedState.workflowId,
        workflowName:     savedState.definition.name,
        restartFromNode:  nodeId,
        restartFromLabel: nodeLabel,
        completedNodes:   rebuiltState.completedNodeIds.length,
        frontierNodes:    rebuiltState.currentNodeIds,
        status:           'restarted',
        message:          `Workflow "${ savedState.definition.name }" restarted from node "${ nodeLabel }". The workflow orchestration system has taken over from this point.`,
      }, null, 2),
    };
  }
}
