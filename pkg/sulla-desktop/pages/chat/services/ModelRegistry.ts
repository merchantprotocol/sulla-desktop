// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ModelDescriptor } from '../models/Thread';

/**
 * List of available models. For phase 0 this is hardcoded; phase 4
 * fetches from `sulla meta/list_models` or an agent endpoint.
 */
export const defaultModels: readonly ModelDescriptor[] = Object.freeze([
  { id: 'claude-fable-5-2',    name: 'fable-5.2',    tier: 'hosted', ctx: '1M ctx'   },
  { id: 'claude-opus-5-6',     name: 'opus-5.6',     tier: 'hosted', ctx: '1M ctx'   },
  { id: 'claude-sonnet-5-6',   name: 'sonnet-5.6',   tier: 'hosted', ctx: '1M ctx'   },
  { id: 'claude-haiku-5-5',    name: 'haiku-5.5',    tier: 'hosted', ctx: '200K ctx' },
  { id: 'claude-fable-5-1',    name: 'fable-5.1',   tier: 'hosted', ctx: '1M ctx'   },
  { id: 'claude-opus-5-5',     name: 'opus-5.5',    tier: 'hosted', ctx: '1M ctx'   },
  { id: 'claude-opus-5',       name: 'opus-5',      tier: 'hosted', ctx: '1M ctx'   },
  { id: 'claude-sonnet-5',     name: 'sonnet-5',    tier: 'hosted', ctx: '1M ctx'   },
  { id: 'claude-haiku-4-5',    name: 'haiku-4.5',   tier: 'hosted', ctx: '200K ctx' },
  { id: 'gpt-6.3-astra',       name: 'gpt-6.3-astra',tier: 'hosted', ctx: '1M ctx'   },
  { id: 'gpt-6.2-sol',         name: 'gpt-6.2-sol',  tier: 'hosted', ctx: '1M ctx'   },
  { id: 'gpt-6.1-terra',       name: 'gpt-6.1-terra',tier: 'hosted', ctx: '1M ctx'   },
  { id: 'gpt-6-luna',          name: 'gpt-6-luna',   tier: 'hosted', ctx: '1M ctx'   },
  { id: 'gemini-4-neon',       name: 'Gemini 4 Neon',    tier: 'hosted', ctx: '1M ctx'   },
  { id: 'gemini-4-carbon',     name: 'Gemini 4 Carbon',  tier: 'hosted', ctx: '1M ctx'   },
  { id: 'gemini-helium',       name: 'Gemini Helium',     tier: 'hosted', ctx: '1M ctx'   },
  { id: 'gemini-4-hydrogen',   name: 'Gemini 4 Hydrogen', tier: 'hosted', ctx: '1M ctx'   },
  { id: 'gpt-5-thinking',      name: 'gpt-5-think', tier: 'hosted', ctx: '128K ctx' },
  { id: 'mixtral-8x22b',       name: 'mixtral',     tier: 'local',  ctx: '64K ctx'  },
  { id: 'qwen-2-5-coder-32b',  name: 'qwen-coder',  tier: 'local',  ctx: '32K ctx'  },
]);

export function findModel(id: string): ModelDescriptor | null {
  return defaultModels.find(m => m.id === id) ?? null;
}
