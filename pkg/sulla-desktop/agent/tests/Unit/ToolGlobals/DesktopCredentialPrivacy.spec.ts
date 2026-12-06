// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs, { closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  it.each(['ordinary text', 'ordinary text mentioning @synthetic:e1'])('refuses every content read while tainted regardless of AX text: %s', async(text) => {
    const { call, guard, page } = setup();
    const original = edge.runCommand.getMockImplementation()!;
    edge.runCommand.mockImplementation(async(binary, args) => {
      if (args[2] === 'snapshot' && args[4] === 'Calculator') {
        return reply({ snapshot_id: 'other', ref: '@other:e1', text });
      }
      return original(binary, args);
    });

    expect((await call('snapshot', { app: alias })).successBoolean).toBe(true);
    expect((await call('snapshot', { app: 'Calculator' })).successBoolean).toBe(true);
    guard.markCredentialFilled();
    edge.runCommand.mockClear();

    for (const [tool, input] of [
      ['get', { ref: '@synthetic:e1' }],
      ['find', { app: 'Calculator', root: '@synthetic:e1' }],
      ['snapshot', { app: 'Calculator' }],
      ['list_windows', {}],
      ['list_windows', { app: 'Calculator' }],
      ['screenshot', { app: 'Calculator', window_id: 'w2' }],
    ] as const) {
      expect(await call(tool, input)).toEqual({ successBoolean: false, responseString: refusal });
    }
    expect(edge.runCommand).not.toHaveBeenCalled();
    expect((await call('app', { app: 'Calculator', action: 'minimize' })).successBoolean).toBe(true);

    page.destroyed = true;
    page.emit('destroyed');
    const result = await call('snapshot', { app: 'Calculator' });
    expect(result.successBoolean).toBe(true);
    expect(JSON.parse(result.responseString).data.text).toBe(text);
  });

  it('drops another app’s AX result if a fill happens during the helper call', async() => {
    const { call, guard, page } = setup();
    const original = edge.runCommand.getMockImplementation()!;
    edge.runCommand.mockImplementation(async(binary, args) => {
      if (args[2] === 'snapshot') {
        guard.markCredentialFilled();
        page.destroyed = true;
        page.emit('destroyed');
      }
      return original(binary, args);
    });

    expect(await call('snapshot', { app: 'Calculator' })).toEqual({ successBoolean: false, responseString: refusal });
    expect(edge.runCommand.mock.calls.map(([, args]) => args[2])).toContain('snapshot');
  });

  it.each(['stdout', 'stderr'])('never publishes malformed helper %s in a desktop response', async(stream) => {
    const { call } = setup();
    edge.runCommand.mockResolvedValue({ stdout: '', stderr: '', [stream]: '{ truncated ' + marker, exitCode: 1 });

    expect(await call('list_windows', {})).toEqual({
      successBoolean: false,
      responseString: 'agent-desktop returned an invalid response.',
    });
    expect(await call('app', { app: 'Calculator', action: 'minimize' })).toEqual({
      successBoolean: false,
      responseString: 'agent-desktop returned an invalid response.',
    });
  });

  it.each(['fifo', 'symlink'])('refuses a %s screenshot destination without writing through it', async(kind) => {
    const { call } = setup();
    const fallback = edge.runCommand.getMockImplementation()!;
    const directory = mkdtempSync(join(tmpdir(), 'desktop-destination-'));
    const path = join(directory, 'out.png');
    const regular = join(directory, 'regular');
    let reader: number | undefined;
    try {
      if (kind === 'fifo') {
        execFileSync('mkfifo', [path]);
        // A nonblocking reader keeps the old synchronous writer from hanging the
        // entire test process when we deliberately run against that regression.
        reader = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
      } else {
        writeFileSync(regular, 'unchanged');
        symlinkSync(regular, path);
      }
      edge.runCommand.mockImplementation(async(binary, args) => args[2] === 'screenshot'
        ? reply({ data: Buffer.from('synthetic pixels').toString('base64'), format: 'png' })
        : fallback(binary, args));

      expect((await call('screenshot', { app: 'Calculator', path })).successBoolean).toBe(false);
      if (kind === 'symlink') expect(readFileSync(regular, 'utf8')).toBe('unchanged');
    } finally {
      if (reader !== undefined) closeSync(reader);
      rmSync(directory, { recursive: true });
    }
  }, 2_000);

  it.each([false, true])('refuses before publication if a fill changes the revision during staging (existing destination: %s)', async(existing) => {
    const { call, guard, page } = setup();
    const fallback = edge.runCommand.getMockImplementation()!;
    const directory = mkdtempSync(join(tmpdir(), 'desktop-write-privacy-'));
    const path = join(directory, 'out.png');
    if (existing) writeFileSync(path, 'previous synthetic file');
    const markFill = () => {
      guard.markCredentialFilled();
      page.destroyed = true;
      page.emit('destroyed');
    };
    const write = fs.promises.writeFile.bind(fs.promises);
    const io = vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async(...args) => { await write(...args); markFill(); });
    edge.runCommand.mockImplementation(async(binary, args) => args[2] === 'screenshot'
      ? reply({ data: Buffer.from('synthetic pixels').toString('base64'), format: 'png' })
      : fallback(binary, args));

    try {
      expect(await call('screenshot', { app: 'Calculator', path })).toEqual({ successBoolean: false, responseString: refusal });
      // The destination keeps its prior state exactly: absent stays absent, an existing file is untouched.
      expect(readdirSync(directory)).toEqual(existing ? ['out.png'] : []);
      if (existing) expect(readFileSync(path, 'utf8')).toBe('previous synthetic file');
    } finally {
      io.mockRestore();
      rmSync(directory, { recursive: true });
    }
  }, 2_000);

  it('treats the atomic rename as the publication point and never undoes it', async() => {
    const { call, guard, page } = setup();
    const fallback = edge.runCommand.getMockImplementation()!;
    const directory = mkdtempSync(join(tmpdir(), 'desktop-write-publish-'));
    const path = join(directory, 'out.png');
    const rename = fs.promises.rename.bind(fs.promises);
    // A fill after the final pre-publication check can't affect pixels captured and verified before it.
    const io = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async(...args) => {
      await rename(...args);
      guard.markCredentialFilled();
      page.destroyed = true;
      page.emit('destroyed');
    });
    edge.runCommand.mockImplementation(async(binary, args) => args[2] === 'screenshot'
      ? reply({ data: Buffer.from('synthetic pixels').toString('base64'), format: 'png' })
      : fallback(binary, args));

    try {
      const result = await call('screenshot', { app: 'Calculator', path });
      expect(result.successBoolean).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe('synthetic pixels');
      expect(readdirSync(directory)).toEqual(['out.png']);
    } finally {
      io.mockRestore();
      rmSync(directory, { recursive: true });
    }
  }, 2_000);

  it('bounds a stalled screenshot write and never publishes its destination', async() => {
    const { call } = setup();
    const fallback = edge.runCommand.getMockImplementation()!;
    const directory = mkdtempSync(join(tmpdir(), 'desktop-write-timeout-'));
    const path = join(directory, 'out.png');
    let enteredWrite!: () => void;
    let finishWrite!: () => void;
    let finishCleanup!: () => void;
    const started = new Promise<void>(resolve => { enteredWrite = resolve; });
    const stalled = new Promise<void>(resolve => { finishWrite = resolve; });
    const cleaned = new Promise<void>(resolve => { finishCleanup = resolve; });
    const write = vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(() => { enteredWrite(); return stalled; });
    const rm = fs.promises.rm.bind(fs.promises);
    const cleanup = vi.spyOn(fs.promises, 'rm').mockImplementationOnce(async(...args) => { await rm(...args); finishCleanup(); });
    edge.runCommand.mockImplementation(async(binary, args) => args[2] === 'screenshot'
      ? reply({ data: Buffer.from('synthetic pixels').toString('base64'), format: 'png' })
      : fallback(binary, args));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = call('screenshot', { app: 'Calculator', path });
      await started;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await pending).toEqual({ successBoolean: false, responseString: 'Desktop screenshot failed.' });
      expect(existsSync(path)).toBe(false);
      finishWrite();
      await cleaned;
      expect(readdirSync(directory)).toEqual([]);
    } finally {
      finishWrite();
      vi.useRealTimers();
      write.mockRestore();
      cleanup.mockRestore();
      rmSync(directory, { recursive: true });
    }
  }, 2_000);

  it.each([alias, 'Calculator'].flatMap(app => [false, true].map(racesFill => ({ app, racesFill }))))('only writes pixels after authorization ($app, fill during capture: $racesFill)', async({ app, racesFill }) => {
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
      const result = await call('screenshot', { app, path });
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
