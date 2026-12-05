// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { CredentialFilledBrowserSurfaces } from '../../../../main/browserTabs/CredentialFilledBrowserSurfaces';
import { CredentialFilledDocumentGuard } from '../../../../main/browserTabs/CredentialFilledDocumentGuard';
import { DesktopWorker } from '../../../tools/desktop/desktop';
import { DesktopSnapshotRegistry } from '../../../tools/desktop/DesktopSnapshotRegistry';
import { DesktopTargetPolicy } from '../../../tools/desktop/DesktopTargetPolicy';

const edge = vi.hoisted(() => ({ runCommand: vi.fn() }));
vi.mock('electron', () => ({ webContents: { getAllWebContents: () => [] } }));

vi.mock('@pkg/utils/paths', () => ({ default: { resources: '/synthetic/resources' } }));
vi.mock('../../../tools/util/CommandRunner', () => edge);
vi.mock('../../../tools/toolRuntime', () => ({ toolRuntime: {} }));
vi.mock('../../../database/PostgresClient', () => ({ postgresClient: {} }));
vi.mock('../../../app/Repositories/DesktopAuditRepository', () => ({
  DesktopAuditRepository: class { async insert() {} },
}));

const ownPid = 43102;
const alias = 'An unrecognized development process name';
const marker = 'synthetic private AX value';
const refusal = 'Desktop control refused: this app or window is privacy-protected.';

function reply(data: unknown) {
  return { stdout: JSON.stringify({ ok: true, data }), stderr: '', exitCode: 0 };
}

function setup() {
  const page = Object.assign(new EventEmitter(), {
    getURL: () => 'https://example.test/',
    isDestroyed: () => page.destroyed,
    destroyed: false,
  });
  const surfaces = new CredentialFilledBrowserSurfaces(() => [page as any]);
  const guard = CredentialFilledDocumentGuard.forWebContents(page as any);
  const registry = new DesktopSnapshotRegistry();
  const worker = new DesktopWorker(registry, new DesktopTargetPolicy(surfaces, ownPid), 'darwin');
  function call(tool: string, input: unknown) { worker.name = tool; return worker['_validatedCall'](input); }
  const ownWindow = { id: 'w1', pid: ownPid, title: marker, app_name: alias };
  const otherWindow = { id: 'w2', pid: 1234, title: 'Calculator', app_name: 'Calculator' };

  edge.runCommand.mockReset().mockImplementation(async(_binary, args: string[]) => {
    if (args[2] === 'list-windows') {
      if (args[4] === alias) return reply([ownWindow]);
      if (args[4] === 'Calculator') return reply([otherWindow]);
      return reply([ownWindow, otherWindow]);
    }
    if (args[2] === 'snapshot') return reply({ snapshot_id: 'synthetic', ref: '@synthetic:e1', text: marker });
    if (args[2] === 'get') return reply({ value: marker });
    return reply({ path: '/synthetic/other.png' });
  });
  return { call, guard, page, registry };
}

describe('native desktop credential privacy', () => {
  it('uses trusted process identity to refuse own AX reads and screenshots without affecting other apps', async() => {
    const { call, guard, page } = setup();
    expect((await call('snapshot', { app: alias })).successBoolean).toBe(true);

    guard.markCredentialFilled();
    expect(await call('get', { ref: '@synthetic:e1' })).toEqual({ successBoolean: false, responseString: refusal });
    expect(await call('find', { app: 'Calculator', root: '@synthetic:e1' })).toEqual({ successBoolean: false, responseString: refusal });
    expect(await call('snapshot', { app: 'IO.SULLA.DESKTOP' })).toEqual({ successBoolean: false, responseString: refusal });
    expect(await call('screenshot', { app: alias, window_id: 'w1' })).toEqual({ successBoolean: false, responseString: refusal });
    expect(edge.runCommand.mock.calls.map(call => call[1][2])).not.toContain('screenshot');

    const windows = await call('list_windows', {});
    expect(JSON.parse(windows.responseString).data).toEqual([expect.objectContaining({ pid: 1234 })]);
    expect((await call('snapshot', { app: 'Calculator' })).successBoolean).toBe(true);
    expect((await call('screenshot', { app: 'Calculator', window_id: 'w2' })).successBoolean).toBe(true);
    page.destroyed = true;
    page.emit('destroyed');
    expect((await call('snapshot', { app: alias })).successBoolean).toBe(true);
  });

  it.each([false, true])('only writes own-window pixels after authorization (fill during capture: %s)', async(racesFill) => {
    const { call, guard, page } = setup();
    const defaultHelper = edge.runCommand.getMockImplementation()!;
    const directory = mkdtempSync(join(tmpdir(), 'desktop-credential-privacy-'));
    const path = join(directory, 'out.png');
    const pixels = Buffer.from('synthetic pixels');
    edge.runCommand.mockImplementation(async(binary, args) => {
      if (args[2] !== 'screenshot') return defaultHelper(binary, args);
      expect(args).not.toContain(path);
      if (racesFill) {
        guard.markCredentialFilled();
        page.destroyed = true;
        page.emit('destroyed');
      }
      return reply({ data: pixels.toString('base64'), format: 'png', width: 2, height: 3 });
    });

    try {
      const result = await call('screenshot', { app: alias, window_id: 'w1', path });
      expect(result.successBoolean).toBe(!racesFill);
      expect(existsSync(path)).toBe(!racesFill);
      if (racesFill) expect(result.responseString).toBe(refusal);
      else {
        expect(readFileSync(path)).toEqual(pixels);
        expect(JSON.parse(result.responseString).data).toEqual({ path, format: 'png', width: 2, height: 3 });
      }
    } finally {
      rmSync(directory, { recursive: true });
    }
  });
});
