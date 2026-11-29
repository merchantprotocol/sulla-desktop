// SPDX-License-Identifier: GPL-2.0-or-later
import type { BaseThreadState } from '../nodes/Graph';
import type { WorkerModelRoute } from '../languagemodels/workerModelBindings';

/** Owns worker-route and delegation metadata mutations on thread state instances. */
export class WorkerModelRouteMetadata {
  installWorkerRoute(state: BaseThreadState, route: WorkerModelRoute | undefined, task?: { jobId: string; taskIndex: number; generation?: number }): void {
    const meta = state.metadata as any;
    if (route) meta.workerModelRoute = JSON.parse(JSON.stringify(route));
    else delete meta.workerModelRoute;
    if (route && task) meta.workerModelTask = { ...task, generation: task.generation ?? 1 };
    else delete meta.workerModelTask;
  }

  /** Clear delegation bookkeeping for an independent human follow-up, never mutate the job. */
  detachTerminalWorkerChat(state: BaseThreadState): void {
    const meta = state.metadata as any;
    for (const key of ['delegatedJobId', 'inheritedResumeModel', 'savedInheritedModel', 'delegatedGeneration', 'productOwnerWorkflowStep', 'workerModelTask', 'workerModelRoute', 'delegatedTaskIndex', 'managerAgentId', 'managerThreadId', 'workflowParentChannel', 'parentWsChannel', 'activityKeys', 'modelDecisionTask', 'modelDecision', 'modelOverride']) delete meta[key];
    if (!meta.workerModelChatOverride && meta.agent) {
      delete meta.agent.provider;
      delete meta.agent.model;
      delete meta.agent.effort;
    }
  }

  /** Automatic workflow/scheduler messages use the chat envelope too. */
  isWorkerMappingHumanTurn(type: string, channel: string, metadata?: Record<string, any>): boolean {
    return type === 'user_message' && metadata?.inputSource !== 'system' && !metadata?.origin && !channel.toLowerCase().includes('heartbeat');
  }
}

const workerModelRouteMetadata = new WorkerModelRouteMetadata();

export const installWorkerRoute = (state: BaseThreadState, route: WorkerModelRoute | undefined, task?: { jobId: string; taskIndex: number; generation?: number }): void =>
  workerModelRouteMetadata.installWorkerRoute(state, route, task);

export const detachTerminalWorkerChat = (state: BaseThreadState): void =>
  workerModelRouteMetadata.detachTerminalWorkerChat(state);

export const isWorkerMappingHumanTurn = (type: string, channel: string, metadata?: Record<string, any>): boolean =>
  workerModelRouteMetadata.isWorkerMappingHumanTurn(type, channel, metadata);
