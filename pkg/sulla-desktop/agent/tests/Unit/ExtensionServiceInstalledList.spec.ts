// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ExtensionService } from '../../services/ExtensionService';

/**
 * Fake Desktop extension backend: one source of truth for both
 * /v1/extensions (list) and /v1/extensions/status, like the real manager.
 */
class FakeExtensionBackend {
  readonly installed = new Map<string, 'running' | 'stopped'>([['stirling-pdf', 'running']]);

  readonly fetch = vi.fn(async(url: string, init?: RequestInit) => {
    const parsed = new URL(url);
    const id = parsed.searchParams.get('id') ?? '';

    switch (parsed.pathname) {
    case '/v1/extensions':
      return Response.json(Object.fromEntries([...this.installed].map(([extId, status]) => [extId, { version: '1.0.0', metadata: {}, labels: {}, status }])));
    case '/v1/extensions/status':
      return Response.json({ id, status: this.installed.get(id) ?? 'not_installed' });
    case '/v1/extensions/install':
      // Installs take slug:version; the manager lists the slug.
      this.installed.set(id.replace(/:[^:/]*$/, ''), 'running');
      return new Response(null, { status: 201 });
    case '/v1/extensions/start':
      this.installed.set(id, 'running');
      return new Response(`Started ${ id }`);
    case '/v1/extensions/stop':
      this.installed.set(id, 'stopped');
      return new Response(`Stopped ${ id }`);
    case '/v1/extensions/uninstall':
      this.installed.delete(id);
      return new Response(null, { status: 204 });
    default:
      throw new Error(`Unexpected request: ${ url } ${ init?.method ?? 'GET' }`);
    }
  });
}

describe('installed-extension list agrees with extension status', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  // Story: an agent installs a recipe and confirms it from list_installed_extensions.
  // Asked: 2026-12-16 · Source: marketplace-qa-evidence/acceptance-2026-12-16-qa-fixes.txt (Vaultwarden not listed while running)
  // Catches: the 60-second installed-extension cache hiding a fresh install, or reporting a stale running state.
  it('lists a fresh install with its live status and drops it after uninstall, all inside the cache window', async() => {
    // risk: data accuracy — the list must match get_extension_status after install, stop, start and uninstall
    const backend = new FakeExtensionBackend();
    const service = new ExtensionService();
    (service as any).backendUrl = 'http://127.0.0.1:6107';
    vi.spyOn(service as any, 'getRequestHeaders').mockReturnValue({});
    vi.spyOn(service, 'fetchMarketplaceData').mockResolvedValue([]);
    vi.stubGlobal('fetch', backend.fetch);

    const listed = async() => Object.fromEntries((await service.fetchInstalledExtensions()).map(ext => [ext.id, ext.status]));
    const recipe = 'docker.io/merchantprotocol/vaultwarden';

    // Warm the cache before installing, as the baseline list call did in QA.
    expect(await listed()).toEqual({ 'stirling-pdf': 'running' });

    expect(await service.installExtension(`${ recipe }:2.1.0`)).toEqual({ ok: true });
    expect(await service.getExtensionStatus(recipe)).toBe('running');
    expect(await listed()).toEqual({ 'stirling-pdf': 'running', [recipe]: 'running' });

    expect(await service.stopExtension(recipe)).toEqual({ ok: true });
    expect(await service.getExtensionStatus(recipe)).toBe('stopped');
    expect((await listed())[recipe]).toBe('stopped');

    expect(await service.startExtension(recipe)).toEqual({ ok: true });
    expect((await listed())[recipe]).toBe('running');

    expect(await service.uninstallExtension(recipe)).toEqual({ ok: true });
    expect(await service.getExtensionStatus(recipe)).toBe('not_installed');
    expect(await listed()).toEqual({ 'stirling-pdf': 'running' });
  });
});
