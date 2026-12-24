// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolManifest } from '../registry';

export const modelsToolManifests: ToolManifest[] = [
  {
    name:        'models_providers',
    description: 'List AI model providers, whether each is connected/on or disconnected/off, whether any required CLI is installed in the Sulla VM, and whether Sulla can use it.',
    category:    'models',
    schemaDef:   {
      include_disconnected: { type: 'boolean', optional: true, description: 'Include disconnected/off providers. Defaults to true.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./providers'),
  },
  {
    name:        'models_list',
    description: 'List models available for one provider using Sulla provider discovery, with static catalog fallback when live discovery is unavailable.',
    category:    'models',
    schemaDef:   {
      provider: { type: 'string', description: 'Provider id, e.g. codex, claude-code, antigravity, grok, openai, anthropic, google, cohere.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./list'),
  },
  {
    name:        'models_usage',
    description: 'Read locally tracked usage, API-equivalent cost estimates, model breakdowns, trends, and the latest subscription limit windows emitted by provider CLIs. Pass view:"insights" (or include_insights:true) to also get the `insights` key, which explains where tokens went: today vs yesterday (Pacific time), top agents/jobs by tokens, turns and tokens by wake reason, empty-turn share, quota used per provider (live/stale/not reported), recent runaway alarms, and plain-word headlines.',
    category:    'models',
    schemaDef:   {
      provider: { type: 'string', optional: true, description: 'Optional provider filter, e.g. codex, claude-code, antigravity, grok, or openai.' },
      model:    { type: 'string', optional: true, description: 'Optional exact model id filter.' },
      profile_id: { type: 'string', optional: true, description: 'Profile boundary for durable meterable usage totals. Defaults to default.' },
      hours:    { type: 'number', optional: true, description: 'Lookback window in hours. Defaults to 24.' },
      view:     { type: 'string', optional: true, description: 'Set to "insights" to append the fleet-wide `insights` key (where tokens went). Omitted by default.' },
      include_insights: { type: 'boolean', optional: true, description: 'Same as view:"insights": append the `insights` key. Defaults to false.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./usage'),
  },
  {
    name:        'models_usage_alarm_replay',
    description: 'Dry-run the runaway alarm over stored history: returns which incidents (one agent over N empty turns in an hour, or the fleet over its turns/hour limit) would have fired and when. Reads only; never stops, messages or records anything.',
    category:    'models',
    schemaDef:   {
      from:                       { type: 'string', description: 'Start of the replay, ISO date, e.g. 2026-12-22T00:00:00Z.' },
      to:                         { type: 'string', optional: true, description: 'End of the replay, ISO date. Defaults to now. At most 8 days after from.' },
      step_minutes:               { type: 'number', optional: true, description: 'Minutes between evaluated windows (1-60). Defaults to 5, the live alarm interval.' },
      empty_turns_per_agent_hour: { type: 'number', optional: true, description: 'Override the per-agent empty-turns limit for this replay. Defaults to the Settings value (20). 0 switches the rule off.' },
      fleet_turns_per_hour:       { type: 'number', optional: true, description: 'Override the fleet turns/hour limit for this replay. Defaults to the Settings value (1500). 0 switches the rule off.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./usage_alarm_replay'),
  },
];
