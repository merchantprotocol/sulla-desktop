// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { buildWorkspaceSection } from '../../../prompts/sections/workspace';
import type { PromptBuildContext } from '../../../prompts/SystemPromptBuilder';
import { VM_EXEC_ROUTE } from '../../../prompts/vmExecutionRoute';

describe('workspace prompt section', () => {
  it('keeps every mode container-first and points keepers to GitHub and Files', () => {
    // risk: workspace isolation — stale compiled guidance can put agent scratch back on the shared VM disk.
    for (const mode of ['full', 'minimal', 'local'] as const) {
      const section = buildWorkspaceSection({ mode } as PromptBuildContext);
      const content = section?.content ?? '';

      expect(content).not.toContain('/mnt/worktrees');
      expect(content).toContain('Do everyday work in your own container by default;');
      expect(content).toContain('All shell commands via the `exec` tool execute inside this container.');
      expect(content).toContain(VM_EXEC_ROUTE);
      expect(content).toContain('sulla meta/exechost');
      expect(content).toContain('when the task truly needs that location');
      expect(content).toContain('Push code worth keeping to GitHub.');
      expect(content).toContain('Save plans, reports, decisions, and notes worth keeping to Sulla Files.');
    }
  });
});
