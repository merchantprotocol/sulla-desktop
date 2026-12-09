// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { execFileSync } from 'node:child_process';
import fs, { closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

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
function reply(data: unknown) {
  return { stdout: JSON.stringify({ ok: true, data }), stderr: '', exitCode: 0 };
}

function setup(windowTitle = marker) {
  const registry = new DesktopSnapshotRegistry();
  const worker = new DesktopWorker(registry, new DesktopTargetPolicy(), 'darwin');
  function call(tool: string, input: unknown) { worker.name = tool; return worker['_validatedCall'](input); }
  const ownWindow = { id: 'w1', pid: ownPid, title: windowTitle, app_name: alias };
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
  return { call, registry };
}

describe('native desktop credential privacy', () => {

  // risk: permissions — the former Sulla-window block must not hide desktop state from agents.
  it('returns desktop reads of the Sulla window without an extra self-app block', async() => {
    const { call } = setup();

    const result = await call('snapshot', { app: 'Sulla Desktop' });

    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain(marker);
    expect(edge.runCommand).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining(['snapshot']), expect.any(Object));
  });

  it.each(['Keychain Access', '1Password', 'Bitwarden', 'localhost:4777'])(
    'refuses a window titled %s even when its app name is not protected', async(title) => {
      const { call } = setup(title);

      const result = await call('snapshot', { app: alias, window_id: 'w1' });

      expect(result).toEqual({
        successBoolean: false,
        responseString: 'Desktop control refused: this app or window is privacy-protected.',
      });
      expect(edge.runCommand).toHaveBeenCalledTimes(1);
      expect(edge.runCommand).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining(['list-windows']), expect.any(Object));
    },
  );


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


  it('treats the atomic rename as the screenshot publication point', async() => {
    const { call } = setup();
    const fallback = edge.runCommand.getMockImplementation()!;
    const directory = mkdtempSync(join(tmpdir(), 'desktop-write-publish-'));
    const path = join(directory, 'out.png');
    const rename = fs.promises.rename.bind(fs.promises);
    const io = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async(...args) => await rename(...args));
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

});
