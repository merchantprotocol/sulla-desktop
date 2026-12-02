/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PluginBridgeRequestParser } from '@pkg/main/plugins/PluginBridgeRequestParser';
import { PluginProtocolHandler, type PluginVersionDirectory, type PluginVersionIntegrity } from '@pkg/main/plugins/PluginProtocolHandler';
import type { PluginNetworkGrants } from '@pkg/main/plugins/PluginNetworkPolicy';

const PLUGIN_ID = 'com.sulla.sandbox-test';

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

  describe('protocol integrity', () => {
    const directories: string[] = [];
    afterEach(async() => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))) });

    const createHandler = async(integrity: PluginVersionIntegrity) => {
      const directory = await mkdtemp(path.join(os.tmpdir(), 'sulla-plugin-integrity-'));
      directories.push(directory);
      await writeFile(path.join(directory, 'panel.js'), 'trusted plugin source');
      const versions: PluginVersionDirectory = { activeVersionDir: () => directory };
      const grants: PluginNetworkGrants = { allowedOrigins: () => [] };
      return { handler: new PluginProtocolHandler(PLUGIN_ID, versions, grants, integrity), directory };
    };

    // risk: permissions — changed or unavailable active content is never served from a cached path.
    it('refuses to serve and reports an integrity mismatch', async() => {
      const integrity: PluginVersionIntegrity = { verifyActive: vi.fn(async() => null), reportIntegrityFailure: vi.fn() };
      const { handler } = await createHandler(integrity);

      const response = await handler.handle({ url: `sulla-plugin://${ PLUGIN_ID }/panel.js` });

      expect(response.status).toBe(404);
      expect(integrity.verifyActive).toHaveBeenCalledWith(PLUGIN_ID);
      expect(integrity.reportIntegrityFailure).toHaveBeenCalledWith(PLUGIN_ID);
    });

    // risk: permissions — a new view-start performs a fresh check while resource loads share one verification.
    it('caches verification only for one view-start', async() => {
      const verifyActive = vi.fn(async() => ({ version: '1.0.0', dir: '' }));
      const integrity: PluginVersionIntegrity = { verifyActive, reportIntegrityFailure: vi.fn() };
      const { handler, directory } = await createHandler(integrity);
      verifyActive.mockResolvedValue({ version: '1.0.0', dir: directory });
      const request = { url: `sulla-plugin://${ PLUGIN_ID }/panel.js` };

      expect((await handler.handle(request)).status).toBe(200);
      expect((await handler.handle(request)).status).toBe(200);
      expect(verifyActive).toHaveBeenCalledTimes(1);
      handler.beginViewStart();
      expect((await handler.handle(request)).status).toBe(200);
      expect(verifyActive).toHaveBeenCalledTimes(2);
    });
  });
});
