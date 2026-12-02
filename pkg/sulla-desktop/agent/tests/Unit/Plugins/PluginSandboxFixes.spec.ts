/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { describe, expect, it, vi } from 'vitest';

import { PluginBridgeRequestParser } from '@pkg/main/plugins/PluginBridgeRequestParser';

describe('Plugin sandbox security fixes', () => {
  describe('request parser', () => {
    const parser = new PluginBridgeRequestParser();

    // risk: availability — attacker-controlled nesting is bounded before recursive serialization.
    it('rejects nesting beyond the depth limit without invoking toJSON', () => {
      const params: Record<string, unknown> = {};
      let cursor = params;
      for (let level = 0; level < 34; level++) {
        const child: Record<string, unknown> = {};
        cursor.child = child;
        cursor = child;
      }
      const toJSON = vi.fn(() => ({}));
      Object.defineProperty(params, 'toJSON', { value: toJSON });

      expect(parser.parse({ id: 'deep', method: 'storage.set', params })).toMatchObject({ kind: 'invalid', message: 'request is too large' });
      expect(toJSON).not.toHaveBeenCalled();
    });

    // risk: availability — oversize strings are rejected before serialization allocates a copy.
    it('rejects a value over the byte budget without invoking toJSON', () => {
      const params = { value: 'x'.repeat(1_100_000) };
      const toJSON = vi.fn(() => ({}));
      Object.defineProperty(params, 'toJSON', { value: toJSON });

      expect(parser.parse({ id: 'large', method: 'storage.set', params })).toMatchObject({ kind: 'invalid', message: 'request is too large' });
      expect(toJSON).not.toHaveBeenCalled();
    });
  });
});
