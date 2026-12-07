// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolManifest } from '../registry';

export const secretaryToolManifests: ToolManifest[] = [
  {
    name:        'start',
    description: 'Offer Secretary Mode in a background tab. The human switches to it and presses START to begin listening; this tool never focuses the window or starts the microphone. Reports "already listening" when a session is active.',
    category:    'secretary',
    schemaDef:   {},
    operationTypes: ['execute'],
    loader:         () => import('./start'),
  },
  {
    name:        'stop',
    description: 'Stop Secretary Mode — ends the active listening session. Use when the user asks to "stop taking notes", "end secretary mode", "stop listening". No-op if not currently listening.',
    category:    'secretary',
    schemaDef:   {},
    operationTypes: ['execute'],
    loader:         () => import('./stop'),
  },
  {
    name:        'status',
    description: 'Check whether Secretary Mode is currently listening. Returns JSON { listening: boolean, tabId: string | null }. Use before start/stop if you need to condition on current state.',
    category:    'secretary',
    schemaDef:   {},
    operationTypes: ['read'],
    loader:         () => import('./status'),
  },
];
