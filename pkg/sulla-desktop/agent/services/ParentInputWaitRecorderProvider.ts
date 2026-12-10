// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import Logging from '../../utils/logging';
import { DesktopPostgresConnection } from '../app/Database/DesktopPostgresConnection';
import { AgentJobMessagingRepository } from '../app/Repositories/AgentJobMessagingRepository';
import { PostgresAgentInboxRepository } from '../app/Repositories/PostgresAgentInboxRepository';
import { PostgresConsumedInputStore } from '../app/Repositories/PostgresConsumedInputStore';
import { postgresClient } from '../database/PostgresClient';
import { ConsumedInputRegistry } from './ConsumedInputRegistry';
import { InputAcknowledgementDiagnostics } from './InputAcknowledgementDiagnostics';
import { InputAcknowledgementRetrier } from './InputAcknowledgementRetrier';
import { AgentJobCompletionAcknowledger, ParentInputAcknowledger } from './ParentInputAcknowledger';
import { ParentInputWaitRecorder } from './ParentInputWaitRecorder';

export class ParentInputWaitRecorderProvider {
  private sharedResources?: {
    recorder: ParentInputWaitRecorder;
    consumedInputs: ConsumedInputRegistry;
  };

  constructor(private readonly createResources: () => {
    recorder: ParentInputWaitRecorder;
    consumedInputs: ConsumedInputRegistry;
  }) {}

  get(): ParentInputWaitRecorder {
    return this.resources().recorder;
  }

  getConsumedInputRegistry(): ConsumedInputRegistry {
    return this.resources().consumedInputs;
  }

  private resources(): { recorder: ParentInputWaitRecorder; consumedInputs: ConsumedInputRegistry } {
    return this.sharedResources ??= this.createResources();
  }
}

/** One lazy shared instance for waits restored without their runtime-only callback/symbols. */
export const parentInputWaitRecorderProvider = new ParentInputWaitRecorderProvider(() => {
  const connection = new DesktopPostgresConnection(postgresClient);
  const consumedInputs = new ConsumedInputRegistry(new PostgresConsumedInputStore(connection));
  const acknowledgementRetrier = new InputAcknowledgementRetrier(Logging.perf);
  const acknowledgementDiagnostics = new InputAcknowledgementDiagnostics(Logging.perf);
  const agentJobMessages = new AgentJobMessagingRepository(connection, consumedInputs, acknowledgementRetrier, acknowledgementDiagnostics);
  const agentInbox = new PostgresAgentInboxRepository(connection, consumedInputs, acknowledgementDiagnostics);
  const completions = new AgentJobCompletionAcknowledger(async() => {
    const { agentJobProvider } = await import('../app/Providers/AgentJobServiceProvider');
    return agentJobProvider;
  });
  const acknowledger = new ParentInputAcknowledger(agentJobMessages, agentInbox, Logging.perf, completions);

  return {
    consumedInputs,
    recorder: new ParentInputWaitRecorder(Logging.perf, Date.now, consumedInputs, acknowledgementRetrier, acknowledger),
  };
});
