// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolManifest } from '../registry';

export const uiToolManifests: ToolManifest[] = [
  {
    name:        'open_tab',
    description: 'Open or focus a built-in Sulla Desktop view (Use Cases, vault, integrations, routines, history, secretary, chat, document, browser, files, agents, decide, preferences, docker). Use this when the user asks to "open" or "show me" a section of the app. For external URLs or extension web UIs (e.g. Twenty CRM at localhost:30207), use browser/tab instead.',
    category:    'ui',
    schemaDef:   {
      mode: {
        type:        'string',
        optional:    true,
        description: 'Built-in view to open. One of: use-cases (aliases: packages, marketplace), vault, integrations, routines, history, secretary, chat, document, browser, welcome, agents, files, decide, preferences (alias: settings), models, audio, docker. Use Cases are ready-made jobs bundled into one download. preferences opens the Preferences tab; models opens it on AI models (provider and model); audio opens it on Voice & audio (microphone, speaker, voice); docker opens the Docker tab (containers, images, volumes, snapshots).',
      },
      section: {
        type:        'string',
        optional:    true,
        description: 'With preferences: the section to show (general, appearance, models, personality, heartbeat, voice, workflows, account, files, privacy, docker, advanced). With docker: the page to show (containers, images, volumes, networks, ports, snapshots, options).',
      },
      url: {
        type:        'string',
        optional:    true,
        description: 'Alternative to mode — opens a raw browser tab on the given URL inside Sulla Desktop.',
      },
    },
    operationTypes: ['execute'],
    loader:         () => import('./open_tab'),
  },
  {
    name:        'storage_cleanup_preview',
    description: 'Read scoped Sulla VM code-workspace usage, optionally prepare an immutable review plan, and open Preferences > Files. This tool cannot confirm or remove anything.',
    category:    'ui',
    schemaDef:   {
      target_ids: {
        type:        'array',
        optional:    true,
        items:       { type: 'string' },
        description: 'Optional eligible target ids from a prior inventory. Creates a review plan only; native human confirmation is still required.',
      },
      open: {
        type:        'boolean',
        optional:    true,
        default:     true,
        description: 'Open Preferences > Files so the human can inspect the same inventory.',
      },
    },
    operationTypes:  ['read'],
    executionTarget: 'desktop-local',
    placements:      ['desktop'],
    relayable:       false,
    sideEffect:      'read',
    loader:          () => import('./storage_cleanup_preview'),
  },
  {
    name:        'agent_container_prune',
    description: 'Run one desktop-local pass over finished Sulla agent containers. Defaults to a dry run; set dryRun=false to remove only stopped, terminal-job agent containers. simulateUsagePercent can exercise the pressure path without changing disk usage.',
    category:    'ui',
    schemaDef:   {
      dryRun: {
        type:        'boolean',
        optional:    true,
        default:     true,
        description: 'Report containers that would be removed without changing Docker state. Defaults to true.',
      },
      simulateUsagePercent: {
        type:        'number',
        optional:    true,
        description: 'Simulate initial VM and Mac disk usage for this pass (0-100). Invalid readings fail closed for pressure pruning.',
      },
    },
    operationTypes:  ['execute'],
    executionTarget: 'desktop-local',
    placements:      ['desktop'],
    relayable:       false,
    sideEffect:      'write',
    loader:          () => import('./agent_container_prune'),
  },
];
