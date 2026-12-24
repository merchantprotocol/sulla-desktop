// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DesktopPostgresConnection } from '../Database/DesktopPostgresConnection';
import { AlarmIncidentRepository } from '../Repositories/AlarmIncidentRepository';
import { ProviderUsageRecordRepository } from '../Repositories/ProviderUsageRecordRepository';
import { TurnInsightsRepository } from '../Repositories/TurnInsightsRepository';
import { RunawayAlarmCardPresenter } from '../Services/RunawayAlarm/RunawayAlarmCardPresenter';
import { RunawayAlarmCardSender, type RunawayCardTarget, type RunawayCardTargetResolver } from '../Services/RunawayAlarm/RunawayAlarmCardSender';
import { RunawayAlarmScheduler } from '../Services/RunawayAlarm/RunawayAlarmScheduler';
import { RunawayAlarmService } from '../Services/RunawayAlarm/RunawayAlarmService';
import { RunawayDetector } from '../Services/RunawayAlarm/RunawayDetector';
import type { RunawayCardDecisions } from '../Services/RunawayAlarm/RunawayAlarmCardSender';
import { StopPrincipal } from '../ValueObjects/StopPrincipal';
import { agentJobProvider } from './AgentJobServiceProvider';
import { postgresClient } from '../../database/PostgresClient';
import { SullaSettingsModel } from '../../database/models/SullaSettingsModel';
import { PendingDecisionRepository } from '../../repositories/PendingDecisionRepository';

/** The default top-level Sulla chat, resolved the same way as the provider quota notice. */
class DefaultSullaChatCardTarget implements RunawayCardTargetResolver {
  async resolve(): Promise<RunawayCardTarget | undefined> {
    const [{ A2aVisibleThreadRepository }, { SULLA_DESKTOP_CHANNEL_ID }, { GraphRegistry }] = await Promise.all([
      import('../../services/A2aVisibleDmThread'),
      import('../../services/ChatAgentRouting'),
      import('../../services/GraphRegistry'),
    ]);
    const remembered = await new A2aVisibleThreadRepository(SullaSettingsModel).defaultSullaChatThread();
    const threadId = remembered || GraphRegistry.findThreadByChannel(SULLA_DESKTOP_CHANNEL_ID);
    return threadId ? { conversationId: threadId, channel: SULLA_DESKTOP_CHANNEL_ID } : undefined;
  }
}

/** DecisionService loaded on first card so this provider stays out of its module load order. */
class LazyDecisionCards implements RunawayCardDecisions {
  async requestQuestion(...args: Parameters<RunawayCardDecisions['requestQuestion']>) {
    const { decisionService } = await import('../../services/DecisionService');
    return decisionService.requestQuestion(...args);
  }
}

export class RunawayAlarmServiceProvider {
  readonly incidents: AlarmIncidentRepository;
  readonly alarm: RunawayAlarmService;
  readonly scheduler: RunawayAlarmScheduler;

  constructor() {
    const connection = new DesktopPostgresConnection(postgresClient);
    const presenter = new RunawayAlarmCardPresenter();
    this.incidents = new AlarmIncidentRepository(connection);
    const cards = new RunawayAlarmCardSender(new LazyDecisionCards(), new DefaultSullaChatCardTarget(), new PendingDecisionRepository(postgresClient), presenter);
    this.alarm = new RunawayAlarmService(
      new TurnInsightsRepository(postgresClient),
      new ProviderUsageRecordRepository(connection),
      this.incidents,
      SullaSettingsModel,
      new RunawayDetector(),
      { job: jobId => agentJobProvider.jobs.job(jobId) },
      { stopTask: (jobId, taskIndex, reason) => agentJobProvider.service.stopJobTask(jobId, taskIndex, StopPrincipal.system('runaway-alarm'), reason) },
      cards,
      presenter,
    );
    this.scheduler = new RunawayAlarmScheduler(this.alarm);
  }
}

export const runawayAlarmProvider = new RunawayAlarmServiceProvider();
