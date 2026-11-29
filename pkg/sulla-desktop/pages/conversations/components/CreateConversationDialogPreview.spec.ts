// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { CreateConversationDialogPreview } from './CreateConversationDialogPreview';

describe('CreateConversationDialogPreview', () => {
  it('builds two initials from the first two words and ignores extra spaces', () => {
    // risk: data accuracy; the preview badge must reflect the name the person typed
    const preview = new CreateConversationDialogPreview();
    expect(preview.initials('  design   team ops ')).toBe('DT');
    expect(preview.initials('ops')).toBe('O');
    expect(preview.initials('   ')).toBe('');
  });

  it('keeps an emoji initial whole instead of splitting it into a broken half character', () => {
    // risk: data accuracy; UTF-16 slicing would render a lone surrogate (a garbage glyph)
    const preview = new CreateConversationDialogPreview();
    expect(preview.initials('🥘 recipes')).toBe('🥘R');
  });

  it('falls back to the placeholder only while the trimmed name is empty', () => {
    // risk: data accuracy; the preview must show the real name once one is typed
    const preview = new CreateConversationDialogPreview();
    expect(preview.displayName('   ', 'release-planning')).toBe('release-planning');
    expect(preview.displayName(' launch ', 'release-planning')).toBe('launch');
  });
});
