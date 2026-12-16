// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolManifest } from '../registry';

/** Read-only diagnostics for the eight-domain memory writer inbox. */
export const memoryInboxToolManifests: ToolManifest[] = [
  {
    name:        'writer_inbox_status',
    category:    'memory',
    description: 'Show the memory writer inbox queue lag for the eight memory domains (agent, business, environment, human, observation, projects, skills, world): pending and claimable thread counts, claimed rows, oldest pending age, time until the next row settles, and the last claimed/acked batch per domain in this process. Read-only.',
    schemaDef:   {
      domain: { type: 'string', optional: true, enum: ['agent', 'business', 'environment', 'human', 'observation', 'projects', 'skills', 'world'], description: 'Only this domain. Default: all eight.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./writer_inbox_status'),
  },
];
