// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { RunawayIncident } from './RunawayAlarmTypes';

export interface RunawayAlarmCardText { title: string; question: string }

/** Plain-words text for the one human card an incident raises, and the stop reason the manager sees. */
export class RunawayAlarmCardPresenter {
  private static readonly WAKE_WORDS: Readonly<Record<string, string>> = {
    human_message:        'human messages',
    heartbeat:            'heartbeats',
    peer_message:         'peer messages from another agent',
    orchestrator_message: 'messages from its manager',
    wait_complete:        'finished waits',
    child_result:         'results from its own sub-agents',
    reminder:             'reminders',
    other:                'other wakes',
  };

  /** The stop reason. The manager reads it in the stop result, which is its only notice. */
  stopReason(incident: Pick<RunawayIncident, 'emptyTurns' | 'dominantWakeReason'>): string {
    return `Runaway alarm: ${ incident.emptyTurns } empty turns in 1h, mostly woken by ${ this.wakeWords(incident.dominantWakeReason) }. ` +
      'It stays stopped; only a human resume or a deliberate relaunch restarts this work. Do not re-send the message that woke it.';
  }

  card(incident: RunawayIncident): RunawayAlarmCardText {
    return incident.rule === 'fleet_turns' ? this.fleetCard(incident) : this.agentCard(incident);
  }

  private agentCard(incident: RunawayIncident): RunawayAlarmCardText {
    const name = incident.agentLabel || incident.agentId || 'An agent';
    const where = incident.jobId ? ` (job ${ incident.jobId }${ incident.taskIndex === null ? '' : ` task ${ incident.taskIndex }` })` : '';
    const action = this.actionWords(incident);
    return {
      title:    `Runaway alarm: ${ name }`,
      question: `${ name }${ where } had ${ this.number(incident.emptyTurns) } empty turns in the last hour ` +
        `(${ this.number(incident.turns) } turns in all; the limit is ${ this.number(incident.threshold) }). ` +
        `It was mostly woken by ${ this.wakeWords(incident.dominantWakeReason) } and used ${ this.tokens(incident.tokensLastHour) } in that hour. ${ action }`,
    };
  }

  private fleetCard(incident: RunawayIncident): RunawayAlarmCardText {
    const top = incident.topAgents.slice(0, 5).map(row => `${ row.agentId || row.threadId || 'unknown' }${ row.jobId ? ` (job ${ row.jobId })` : '' }: ` +
      `${ this.number(row.turns) } turns, ${ this.number(row.emptyTurns) } empty`).join('; ');
    return {
      title:    'Runaway alarm: the whole fleet',
      question: `Agents ran ${ this.number(incident.turns) } turns in the last hour (the limit is ${ this.number(incident.threshold) }); ` +
        `${ this.number(incident.emptyTurns) } were empty. Most were woken by ${ this.wakeWords(incident.dominantWakeReason) }. ` +
        `They used ${ this.tokens(incident.tokensLastHour) } in that hour.${ top ? ` Busiest: ${ top }.` : '' } ` +
        'Sulla stops only agents over the per-agent limit, each with its own card; it never stops a chat you are in.',
    };
  }

  private actionWords(incident: RunawayIncident): string {
    switch (incident.stopOutcome) {
    case 'stopped':
      return `Sulla stopped it${ incident.managerNotified ? ' and its manager was told' : '' }. It stays stopped until you or its manager restarts the work.`;
    case 'already-finished': return 'It had already finished, so there was nothing to stop.';
    case 'skipped_no_job': return 'It is a top-level chat, so Sulla did not stop it. Check it yourself.';
    case 'forbidden':
    case 'not-found':
    default:
      return 'Sulla could not stop it automatically. Stop it from the Agents view.';
    }
  }

  private wakeWords(reason: string | null): string {
    return reason ? RunawayAlarmCardPresenter.WAKE_WORDS[reason] ?? reason.replace(/_/g, ' ') : 'an unknown wake reason';
  }

  private tokens(value: number): string {
    if (!Number.isFinite(value) || value <= 0) return 'no recorded tokens';
    if (value >= 1e9) return `${ (value / 1e9).toFixed(2) }B tokens`;
    if (value >= 1e6) return `${ (value / 1e6).toFixed(1) }M tokens`;
    if (value >= 1e3) return `${ (value / 1e3).toFixed(1) }k tokens`;
    return `${ Math.round(value) } tokens`;
  }

  private number(value: number): string { return Math.round(value).toLocaleString('en-US') }
}
