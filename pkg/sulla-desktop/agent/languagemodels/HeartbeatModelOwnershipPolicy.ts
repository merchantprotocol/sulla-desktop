// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WorkerModelRoute } from './workerModelBindings';
import { isAgentModelChoice } from './threadModelChoice';
import type { AgentModelChoice } from './modelRoutingTypes';

export interface HeartbeatAgentModelInput {
  modelChoice?: AgentModelChoice | null;
  modelChoiceExplicit?: boolean;
  workerModelRoute?: WorkerModelRoute;
}

export interface HeartbeatAgentModelOwnership {
  hasOwnModel: boolean;
  modelChoice?: AgentModelChoice;
}

/** One definition of whether an agent owns its Heartbeat model, shared by runtime and Preferences. */
export class HeartbeatModelOwnershipPolicy {
  isExplicitNonDefaultChoice(value: unknown): value is AgentModelChoice {
    if (!isAgentModelChoice(value)) return false;
    return value.mode !== 'class' || value.class !== 'standard';
  }

  resolve(input: HeartbeatAgentModelInput): HeartbeatAgentModelOwnership {
    const candidate = input.workerModelRoute?.candidates?.[input.workerModelRoute.selected ?? 0];
    if (candidate) {
      return {
        hasOwnModel: true,
        modelChoice: {
          mode: 'pin',
          provider: candidate.provider,
          model: candidate.model,
          ...(candidate.effort ? { effort: candidate.effort } : {}),
        },
      };
    }

    if (input.modelChoiceExplicit && this.isExplicitNonDefaultChoice(input.modelChoice)) {
      return { hasOwnModel: true, modelChoice: input.modelChoice };
    }

    return { hasOwnModel: false };
  }

  effectiveChoice(heartbeatDefault: AgentModelChoice, agentChoice: AgentModelChoice | undefined, hasOwnModel: boolean): AgentModelChoice {
    return hasOwnModel && agentChoice ? agentChoice : heartbeatDefault;
  }
}
