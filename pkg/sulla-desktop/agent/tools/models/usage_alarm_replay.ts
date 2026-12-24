// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { RunawayAlarmThresholds } from '../../app/ValueObjects/RunawayAlarmThresholds';

/** Dry-run replay of the runaway alarm over stored history. Reads only; never stops, messages or records anything. */
export class ModelsUsageAlarmReplayWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const from = this.date(input.from);
    const to = input.to === undefined || input.to === null || input.to === '' ? new Date() : this.date(input.to);
    if (!from || !to) return { successBoolean: false, responseString: 'from and to must be ISO dates, e.g. "2026-12-22T00:00:00Z".' };
    const { runawayAlarmProvider } = await import('../../app/Providers/RunawayAlarmServiceProvider');
    let thresholds: RunawayAlarmThresholds | undefined;
    if (input.empty_turns_per_agent_hour !== undefined || input.fleet_turns_per_hour !== undefined) {
      const base = await RunawayAlarmThresholds.load((await import('../../database/models/SullaSettingsModel')).SullaSettingsModel);
      const agent = this.override(input.empty_turns_per_agent_hour, base.values.emptyTurnsPerAgentHour, RunawayAlarmThresholds.MAX_AGENT);
      const fleet = this.override(input.fleet_turns_per_hour, base.values.fleetTurnsPerHour, RunawayAlarmThresholds.MAX_FLEET);
      if (agent === 'invalid' || fleet === 'invalid') return { successBoolean: false, responseString: 'Threshold overrides must be whole numbers (0 or less switches that rule off).' };
      thresholds = new RunawayAlarmThresholds({ enabled: true, emptyTurnsPerAgentHour: agent, fleetTurnsPerHour: fleet });
    }
    try {
      const result = await runawayAlarmProvider.alarm.replay(from, to, {
        ...(typeof input.step_minutes === 'number' ? { stepMinutes: input.step_minutes } : {}),
        ...(thresholds ? { thresholds } : {}),
      });
      return {
        successBoolean: true,
        responseString: JSON.stringify({
          note: 'Dry run: shows which runaway-alarm incidents would have fired and when. Nothing was stopped, sent or recorded.',
          ...result,
        }, null, 2),
      };
    } catch (error) {
      return { successBoolean: false, responseString: `Replay failed: ${ error instanceof Error ? error.message : String(error) }` };
    }
  }

  private date(raw: unknown): Date | undefined {
    if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
    const value = new Date(raw);
    return Number.isNaN(value.getTime()) ? undefined : value;
  }

  private override(raw: unknown, current: number | null, max: number): number | null | 'invalid' {
    if (raw === undefined) return current;
    const reading = RunawayAlarmThresholds.parseLimit(raw, max);
    return reading.status === 'invalid' ? 'invalid' : reading.value;
  }
}
