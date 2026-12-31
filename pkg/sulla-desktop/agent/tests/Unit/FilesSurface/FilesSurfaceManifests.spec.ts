// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// The files_surface tools (QA path epic, PR #5030) must be discoverable and run only on the Desktop.
import { describe, expect, it } from 'vitest';

import { allToolManifests } from '../../../tools/allManifests';
import { filesSurfaceToolManifests } from '../../../tools/files_surface/manifests';
import { ToolRegistry } from '../../../tools/registry';

const OPERATIONS = ['open', 'list', 'read', 'click', 'hover', 'type', 'press', 'copy', 'cut', 'paste', 'clipboard_set', 'clipboard_get', 'set_value', 'dialogs', 'set_confirm_default', 'screenshot', 'set_viewport', 'close'];

describe('files_surface tool manifests', () => {
  // Story: S1-S5 agents can discover and call every Files surface operation
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: an operation missing from the catalog, or a files_surface tool routed to a container/VM where no Desktop renderer exists
  it('registers every operation under files_surface, desktop-local, through the shared catalog', async() => {
    const registry = new ToolRegistry();
    registry.registerManifests(allToolManifests);

    expect(registry.getCategories()).toContain('files_surface');
    expect(registry.getToolNamesForCategory('files_surface').sort()).toEqual(OPERATIONS.map(op => `files_surface_${ op }`).sort());
    for (const manifest of filesSurfaceToolManifests) {
      expect(manifest.category).toBe('files_surface');
      expect(registry.getExecutionTarget(manifest.name)).toBe('desktop-local');
    }
    expect(registry.getCategoriesWithDescriptions().find(c => c.category === 'files_surface')?.description).not.toBe('No description available.');
  });

  // Story: S5 every operation after open is scoped to a surface id
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a surface operation whose schema lacks surface_id (so the custody check can't run)
  it('every per-surface operation declares surface_id', () => {
    for (const manifest of filesSurfaceToolManifests.filter(m => !['files_surface_open', 'files_surface_list'].includes(m.name))) {
      expect(Object.keys(manifest.schemaDef ?? {}), manifest.name).toContain('surface_id');
    }
  });

  // Story: S4 screenshots land in the standard screenshot store, never at an agent-chosen path
  // Asked: 2026-12-31 · Source: Opus epic review must-fix (#5040): screenshot drops the free-form path
  // Catches: a path/output parameter letting an agent write PNGs anywhere on disk
  it('files_surface_screenshot accepts no output path', () => {
    const screenshot = filesSurfaceToolManifests.find(m => m.name === 'files_surface_screenshot')!;
    const keys = Object.keys(screenshot.schemaDef ?? {});
    expect(keys).toContain('surface_id');
    for (const forbidden of ['path', 'output', 'output_path', 'file', 'filename']) expect(keys).not.toContain(forbidden);
  });
});
