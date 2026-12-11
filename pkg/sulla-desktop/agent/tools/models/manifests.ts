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
    description: 'Read locally tracked usage, API-equivalent cost estimates, model breakdowns, trends, and the latest subscription limit windows emitted by provider CLIs.',
    category:    'models',
    schemaDef:   {
      provider: { type: 'string', optional: true, description: 'Optional provider filter, e.g. codex, claude-code, antigravity, grok, or openai.' },
      model:    { type: 'string', optional: true, description: 'Optional exact model id filter.' },
      profile_id: { type: 'string', optional: true, description: 'Profile boundary for durable meterable usage totals. Defaults to default.' },
      hours:    { type: 'number', optional: true, description: 'Lookback window in hours. Defaults to 24.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./usage'),
  },
];
