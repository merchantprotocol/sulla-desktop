// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SullaTailscale } from '@pkg/main/tailscale/SullaTailscale';
import { SystemTailscaleDetector } from '@pkg/main/tailscale/SystemTailscaleDetector';
import { TailscaleBinaryLocator } from '@pkg/main/tailscale/TailscaleBinaryLocator';
import { BuiltInTailscaled, TailscaleHostNameProvider, type CommandExecutor } from '@pkg/main/tailscale/TailscaleProcess';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' }, default: {} }));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: vi.fn(), set: vi.fn() } }));

const SYSTEM_CLI = '/usr/local/bin/tailscale';

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  constructor(readonly pid: number) { super() }

  kill(signal: NodeJS.Signals) {
    this.signalCode = signal;
    this.emit('exit');
    return true;
  }

  get alive() { return this.exitCode === null && this.signalCode === null }
}

interface Rig {
  tailscale:    SullaTailscale;
  daemon:       BuiltInTailscaled;
  commands:     string[][];
  spawned:      { binary: string; args: string[]; env: NodeJS.ProcessEnv; child: FakeChild }[];
  processes:    Map<number, string>;
  signalled:    number[];
  enabled:      { value: boolean };
  daemonBinary: string;
}

let root = '';
let userData = '';

function rig(options: {
  enabled?: boolean;
  system?: Record<string, unknown> | null;
  builtIn?: Record<string, unknown>;
  socks5Port?: number;
  userDataPath?: string;
} = {}): Rig {
  const resources = path.join(root, 'resources');
  const locator = new TailscaleBinaryLocator({
    platform:      'darwin',
    arch:          'arm64',
    resourcesPath: resources,
    appPath:       root,
    pathExists:    async candidate => candidate.startsWith(resources) || (!!options.system && candidate === SYSTEM_CLI),
  });
  const commands: string[][] = [];
  const builtIn = options.builtIn ?? { BackendState: 'Running' };
  const executor: CommandExecutor = {
    async run(binary, args) {
      commands.push([binary, ...args]);
      if (binary === '/usr/sbin/scutil') return { stdout: 'Jonathon’s MacBook Pro\n', stderr: '' };
      const isBuiltIn = binary.startsWith(resources);
      if (!isBuiltIn && (binary !== SYSTEM_CLI || !options.system)) throw new Error('no system Tailscale');
      if (args.includes('status')) return { stdout: JSON.stringify(isBuiltIn ? builtIn : options.system), stderr: '' };
      if (args.includes('up')) return { stdout: '', stderr: 'To authenticate, visit:\n\n\thttps://login.tailscale.com/a/abc123\n' };
      return { stdout: '', stderr: '' };
    },
  };
  const spawned: Rig['spawned'] = [];
  const processes = new Map<number, string>();
  const signalled: number[] = [];
  const dataPath = options.userDataPath ?? userData;
  const daemonBinary = locator.bundledDaemonPath();
  const daemon = new BuiltInTailscaled(daemonBinary, dataPath, {
    pathExists:    async() => true,
    allocatePort:  async() => options.socks5Port ?? 45_000,
    delay:         async() => undefined,
    processCommand: async pid => processes.get(pid) ?? null,
    signalProcess: (pid) => { signalled.push(pid); processes.delete(pid) },
    spawn:         (binary, args, spawnOptions) => {
      const child = new FakeChild(5_000 + spawned.length);
      spawned.push({ binary, args, env: spawnOptions.env!, child });
      return child as any;
    },
  });
  const enabled = { value: options.enabled ?? true };
  const tailscale = new SullaTailscale({
    enabledStore:   { getEnabled: async() => enabled.value, setEnabled: async(on) => { enabled.value = on } },
    locator,
    executor,
    systemDetector: new SystemTailscaleDetector(locator, executor),
    daemon,
    hostName:       new TailscaleHostNameProvider({ platform: 'darwin', executor }),
    userDataPath:   () => dataPath,
  });
  rigs.push(tailscale);

  return { tailscale, daemon, commands, spawned, processes, signalled, enabled, daemonBinary };
}

let rigs: SullaTailscale[] = [];

beforeEach(async() => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ts-spec-'));
  userData = path.join(root, 'Sulla Desktop');
});

afterEach(async() => {
  for (const tailscale of rigs) await tailscale.stop().catch(() => undefined);
  rigs = [];
  await fs.rm(root, { recursive: true, force: true });
});

const argValue = (args: string[], flag: string) => args.find(arg => arg.startsWith(`${ flag }=`))!.slice(flag.length + 1);
const exists = (candidate: string) => fs.access(candidate).then(() => true, () => false);

describe('built-in Tailscale sign-in and state (C2)', () => {
  // Story: Jonathon signs in from inside Sulla and stays signed in, with the node named after the Mac
  // Asked: 2026-12-30 · Source: Epic C brief C2 (ACCEPTANCE-mac-to-mac.md)
  // Catches: no login URL, a node without the Mac's name, or quitting Sulla erasing the sign-in
  it('returns the login URL, names the node after the Mac and keeps state across quit', async() => {
    const t = rig({ builtIn: { BackendState: 'NeedsLogin' } });

    await expect(t.tailscale.startLogin()).resolves.toEqual({ authUrl: 'https://login.tailscale.com/a/abc123' });

    const up = t.commands.find(command => command.includes('up'))!;

    expect(up).toContain('--hostname=Jonathon-s-MacBook-Pro');
    const stateDirectory = argValue(t.spawned[0].args, '--statedir');

    expect(stateDirectory.startsWith(userData)).toBe(true);
    await t.tailscale.stop();
    expect(await exists(stateDirectory)).toBe(true);
    expect(t.enabled.value).toBe(true);
    expect(t.commands.some(command => command.includes('logout'))).toBe(false);
  });
});

describe('coexistence with an installed Tailscale app (C3)', () => {
  // Story: Jonathon's own Tailscale app keeps working while Sulla uses or coexists with it
  // Asked: 2026-12-30 · Source: Epic C brief C3
  // Catches: Sulla starting a second daemon, or turning Sulla's Tailscale off touching the system app
  it('uses a signed-in system Tailscale without starting, reconfiguring or stopping it', async() => {
    const t = rig({ system: { BackendState: 'Running' } });

    await t.tailscale.start();
    await expect(t.tailscale.status()).resolves.toMatchObject({ mode: 'system', loggedIn: true });
    await t.tailscale.setEnabled(false);

    expect(t.spawned).toHaveLength(0);
    expect(t.commands.filter(command => command[0] === SYSTEM_CLI && !command.includes('status'))).toEqual([]);
  });
});

describe('off, sign-out and quit leave nothing running (C4)', () => {
  // Story: Turning Tailscale off or signing out leaves no daemon behind, and sign-out forgets the node
  // Asked: 2026-12-30 · Source: Epic C brief C4
  // Catches: a live tailscaled after off/sign-out, or signed-in state surviving sign-out
  it('kills the daemon when turned off and wipes the node state on sign-out', async() => {
    const t = rig();

    await t.tailscale.setEnabled(true);
    await t.tailscale.setEnabled(false);
    expect(t.spawned.map(s => s.child.alive)).toEqual([false]);

    await t.tailscale.setEnabled(true);
    const stateDirectory = argValue(t.spawned[1].args, '--statedir');

    await t.tailscale.logout();
    expect(t.commands.some(command => command.includes('logout'))).toBe(true);
    expect(t.spawned.map(s => s.child.alive)).toEqual([false, false]);
    expect(await exists(stateDirectory)).toBe(false);
    expect(t.enabled.value).toBe(false);
  });

  // Story: Only one private daemon exists, so turning Tailscale off really leaves nothing listening
  // Asked: 2026-12-30 · Source: Epic C brief C4
  // Catches: two status checks arriving together (Remote Access, IPC, monitor) spawning a second, untracked tailscaled
  it('starts a single daemon when two status checks overlap', async() => {
    const t = rig();

    await Promise.all([t.tailscale.status(), t.tailscale.status()]);
    await t.tailscale.setEnabled(false);

    expect(t.spawned).toHaveLength(1);
    expect(t.spawned.filter(s => s.child.alive)).toHaveLength(0);
  });

  // Story: A daemon left by a crash is cleaned on the next start, without harming other processes
  // Asked: 2026-12-30 · Source: Epic C brief C4
  // Catches: an orphan tailscaled surviving restart, or a reused PID being killed
  it('reaps only its own orphaned daemon on start', async() => {
    const stateDirectory = path.join(userData, 'tailscale');

    await fs.mkdir(stateDirectory, { recursive: true });
    for (const [command, shouldDie] of [['own', true], ['other', false]] as const) {
      const t = rig({ enabled: false });

      await fs.writeFile(path.join(stateDirectory, 'tailscaled.pid'), JSON.stringify({ pid: 777, socketPath: path.join(root, 'ts', 's', 's.sock') }));
      t.processes.set(777, command === 'own' ? `${ t.daemonBinary } --tun=userspace-networking` : '/usr/sbin/tailscaled --state=/var/lib');
      await t.tailscale.start();

      expect(t.signalled.includes(777)).toBe(shouldDie);
    }
  });

  // Story: Built-in Tailscale starts on a Mac with a long home folder name
  // Asked: 2026-12-30 · Source: Epic C brief C4 (socket path under 104 bytes)
  // Catches: a LocalAPI socket path macOS refuses to bind
  it('keeps the socket path under the macOS limit for a long user data path', async() => {
    const longData = path.join(root, 'u'.repeat(90), 'Sulla Desktop');
    const t = rig({ userDataPath: longData });

    await t.tailscale.setEnabled(true);

    expect(Buffer.byteLength(argValue(t.spawned[0].args, '--socket'))).toBeLessThan(104);
  });
});

describe('built-in daemon lifecycle and sign-out safety (C1, C3, C4)', () => {
  // Story: The Tailscale that ships inside Sulla is found in the installed app
  // Asked: 2026-12-30 · Source: Epic C brief C1; final review F1
  // Catches: looking anywhere but the packaged resources layout, so the built-in node never starts
  it('locates the bundled binaries in the packaged app layout', async() => {
    // Laid out the way electron-builder ships extraResources inside the .app.
    const resourcesPath = path.join(root, 'Sulla Desktop.app', 'Contents', 'Resources');
    const directory = path.join(resourcesPath, 'resources', 'darwin', 'tailscale');
    const shipped = { cli: path.join(directory, 'tailscale'), daemon: path.join(directory, 'tailscaled') };

    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(shipped.cli, 'synthetic', { mode: 0o755 });
    await fs.writeFile(shipped.daemon, 'synthetic', { mode: 0o755 });

    const original = Object.getOwnPropertyDescriptor(process, 'resourcesPath');

    Object.defineProperty(process, 'resourcesPath', { value: resourcesPath, configurable: true });
    try {
      // The app resolves its resources folder at load time, so load it as the packaged app would.
      vi.resetModules();
      const { TailscaleBinaryLocator: PackagedLocator } = await import('@pkg/main/tailscale/TailscaleBinaryLocator');
      const locator = new PackagedLocator({ platform: 'darwin', appPath: '/nonexistent' });

      await expect(locator.bundled()).resolves.toEqual(shipped);
      expect(locator.bundledDaemonPath()).toBe(shipped.daemon);
    } finally {
      if (original) Object.defineProperty(process, 'resourcesPath', original);
      else delete (process as { resourcesPath?: string }).resourcesPath;
      vi.resetModules();
    }
  });

  // Story: Only one private daemon ever exists
  // Asked: 2026-12-30 · Source: Epic C brief C4; final review F2
  // Catches: two concurrent start() calls spawning two tailscaled processes
  it('spawns once for two concurrent daemon starts', async() => {
    const t = rig();

    await Promise.all([t.daemon.start(), t.daemon.start()]);

    expect(t.spawned).toHaveLength(1);
  });

  // Story: Turning Tailscale off while it is still starting leaves nothing listening
  // Asked: 2026-12-30 · Source: Epic C brief C4; final review F2
  // Catches: a start() in flight spawning (or keeping) a daemon after stop()
  it('leaves nothing running when stopped during start', async() => {
    const t = rig();
    const starting = t.daemon.start().catch(() => undefined);

    await t.daemon.stop();
    await starting;

    expect(t.spawned.filter(s => s.child.alive)).toHaveLength(0);
    expect(t.daemon.isRunning).toBe(false);
  });

  // Story: Signing out of Sulla's Tailscale never signs Jonathon out of his own Tailscale app
  // Asked: 2026-12-30 · Source: Epic C brief C3; final review F3
  // Catches: logout() running the system CLI logout, whether Sulla is on or off
  it.each([true, false])('never logs out the system Tailscale app (enabled: %s)', async(enabled) => {
    const t = rig({ enabled, system: { BackendState: 'Running' } });

    await t.tailscale.logout();

    expect(t.commands.filter(command => command[0] === SYSTEM_CLI && command.includes('logout'))).toEqual([]);
    expect(t.enabled.value).toBe(false);
  });

  // Story: A crash that leaves a broken pid file does not stop Tailscale from starting again
  // Asked: 2026-12-30 · Source: Epic C brief C4; final review fix list
  // Catches: a truncated or garbled pid file permanently blocking the built-in daemon
  it.each(['', '{"pid":12', '{"pid":-1}'])('treats a malformed pid file as stale: %j', async(content) => {
    const stateDirectory = path.join(userData, 'tailscale');

    await fs.mkdir(stateDirectory, { recursive: true });
    await fs.writeFile(path.join(stateDirectory, 'tailscaled.pid'), content);
    const t = rig();

    await t.tailscale.setEnabled(true);

    expect(t.spawned.map(s => s.child.alive)).toEqual([true]);
    expect(t.signalled).toEqual([]);
  });
});

describe('private daemon logging and environment (C7)', () => {
  // Story: Tailscale logs stay on the Mac and the daemon does not inherit Sulla's secrets
  // Asked: 2026-12-30 · Source: Epic C brief C7
  // Catches: log upload to Tailscale, logs outside Sulla's folder, or an API key in the daemon environment
  it('starts with log upload off, local logs and an allowlisted environment', async() => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'synthetic-secret');
    vi.stubEnv('TS_AUTHKEY', 'synthetic-secret');
    const t = rig();

    await t.tailscale.setEnabled(true);
    vi.unstubAllEnvs();
    const { args, env } = t.spawned[0];

    expect(args).toContain('--no-logs-no-support');
    expect(Object.values(env)).not.toContain('synthetic-secret');
    expect(env.TS_LOGS_DIR!.startsWith(userData)).toBe(true);
  });
});

describe('peer access for Mac to Mac (C6)', () => {
  // Story: Mac-to-Mac features never silently use the normal network when Tailscale is off
  // Asked: 2026-12-30 · Source: Epic C brief C6
  // Catches: agentFor/dial returning a plain connection, or peers listed, while off
  it('refuses peer connections with not_enabled when off', async() => {
    const t = rig({ enabled: false });

    await expect(t.tailscale.agentFor('https://imac.tail1234.ts.net:8443')).rejects.toMatchObject({ code: 'not_enabled' });
    await expect(t.tailscale.dial('imac.tail1234.ts.net', 8443)).rejects.toMatchObject({ code: 'not_enabled' });
    await expect(t.tailscale.peers()).resolves.toEqual([]);
    expect(t.spawned).toHaveLength(0);
  });

  // Story: Mac-to-Mac lists the other Mac and reaches it by its tailnet name through the built-in node
  // Asked: 2026-12-30 · Source: Epic C brief C6
  // Catches: the peer missing, or the name being resolved locally (the Mac cannot resolve *.ts.net)
  it('lists the peer and sends its hostname to the SOCKS5 proxy', async() => {
    const requested: string[] = [];
    const proxy = net.createServer((socket) => {
      let stage = 0;
      socket.on('data', (data) => {
        if (stage === 0) {
          stage = 1;
          socket.write(Buffer.from([5, 0]));
        } else if (stage === 1) {
          stage = 2;
          requested.push(data[3] === 3 ? data.subarray(5, 5 + data[4]).toString() : `address-type-${ data[3] }`);
          socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
        } else {
          socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
        }
      });
    });

    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    try {
      const t = rig({
        socks5Port: (proxy.address() as net.AddressInfo).port,
        builtIn:    { BackendState: 'Running', Peer: { k1: { ID: 'n1', HostName: 'imac', DNSName: 'imac.tail1234.ts.net.', TailscaleIPs: ['100.64.0.9'], Online: true } } },
      });

      await t.tailscale.setEnabled(true);
      await expect(t.tailscale.peers()).resolves.toMatchObject([{ hostName: 'imac', dnsName: 'imac.tail1234.ts.net', online: true }]);

      const url = 'http://imac.tail1234.ts.net:8443/api/remote/v1/health';
      const agent = await t.tailscale.agentFor(url);
      const body = await new Promise<string>((resolve, reject) => {
        http.get(url, { agent }, (response) => {
          let text = '';

          response.on('data', chunk => { text += String(chunk) });
          response.on('end', () => resolve(text));
        }).on('error', reject);
      });

      expect(body).toBe('ok');
      expect(requested).toEqual(['imac.tail1234.ts.net']);
    } finally {
      proxy.close();
    }
  });
});
