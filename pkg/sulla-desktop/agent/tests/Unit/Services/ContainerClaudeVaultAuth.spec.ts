// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// Real launcher, MCP host, lease pool, provider bridge and `claude` launcher process.
// Only the edges are faked: the guest VM, the vault, and the Claude CLI binary itself.
import '../../Support/TestHomeEnv';

import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getProviderExecutionTransport } from '../../../languagemodels/ProviderExecutionTransport';
import { AgentContainerClaudeCliShim } from '../../../services/AgentContainerClaudeCliShim';
import { createAgentContainerLifecycle, resetAgentContainerImageResolution, type AgentContainerLifecycle } from '../../../services/AgentContainerLauncher';
import { agentContainerRuntimeRegistry, type AgentContainerRuntimeBinding } from '../../../services/AgentContainerRuntimeRegistry';
import { CONTAINER_PROVIDER_FILES_PATH } from '../../../services/ContainerProviderFileTransport';
import { GUEST_AGENT_WORKSPACES_ROOT, GUEST_PROVIDER_FILES_ROOT, GUEST_RUNTIME_ROOT } from '../../../services/GuestRuntimeTransport';
import { getIntegrationService } from '../../../services/IntegrationService';
import { getOAuthService } from '../../../services/OAuthService';
import { ProviderBridgeLeasePool } from '../../../services/ProviderBridgeLeasePool';
import { runCommand } from '../../../tools/util/CommandRunner';

import { getMCPServerHost } from '@pkg/main/MCPServerHost';
import { configuredVaultBrokerProvider } from '@pkg/vault-broker';

import type { BaseThreadState } from '../../../nodes/Graph';

const edges = vi.hoisted(() => ({
  spawn:               vi.fn(),
  execFile:            vi.fn(),
  createProviderFiles: vi.fn(),
  // The launch resolves its owner from the fixture state; credential lookups go to the (faked) vault.
  vaultAuthority:      false,
}));
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawn: edges.spawn, execFile: edges.execFile }));
vi.mock('electron', () => ({ default: { app: { getVersion: () => 'test', getPath: () => '/tmp' } } }));
vi.mock('@pkg/main/chatCompletionsServer', () => ({ getChatCompletionsServer: () => ({ getApiToken: () => 'fixture-desktop' }) }));
vi.mock('@pkg/main/power/WakeAdmissionRuntime', () => ({ getWakeAdmission: () => ({
  readiness:           () => ({ ready: true }),
  onHumanWakeEvidence: () => undefined,
  admitStart:          async(_request: unknown, start: (signal: AbortSignal) => unknown) => start(new AbortController().signal),
}) }));
vi.mock('../../../services/WebSocketClientService', () => ({ getWebSocketClientService: () => ({ send: async() => true }) }));
vi.mock('../../../services/AgentLaunchDiskPressureNotice', () => ({ AgentLaunchDiskPressureNotice: class { notice(): void {} } }));
vi.mock('@pkg/backend/sullaServiceImages', () => ({ resolveSullaServiceImage: () => ({ image: 'fixture:v1' }), shouldRefreshSullaServiceImage: () => false }));
vi.mock('@pkg/main/sullaFilesMountManager', () => ({ getSullaFilesMountManager: () => ({ guestMountAvailable: () => false }) }));
vi.mock('@pkg/main/threat-proxy', () => ({ egressEnforced: async() => false, applyCurrentEgressPolicy: async() => {} }));
vi.mock('@pkg/agent/utils/sullaPaths', async original => ({ ...await original<object>(), resolveMemorySeedDir: () => '/fixture/seed' }));
vi.mock('../../../services/GuestRuntimeTransport', async original => ({ ...await original<object>(),
  getGuestRuntimeIdentity:                async() => ({ uid: 1000, gid: 1000 }),
  createGuestRuntimeDirectory:            async() => `${ GUEST_AGENT_WORKSPACES_ROOT }/fixture`,
  seedContentAddressedDirectoryIntoGuest: async() => `${ GUEST_RUNTIME_ROOT }/memory-seed/memory-seed-${ 'a'.repeat(64) }`,
  seedDirectoryIntoGuest:                 async() => '',
  chownGuestPaths:                        async() => {},
  ContainerWorkspaceSeeder:               class { async startWithSeed(_id: string, _ws: string, _identity: unknown, start: () => Promise<void>) { await start() } },
  ensureGuestRuntimeDirectory:            async(parent: string, name: string) => `${ parent }/${ name }`,
  ensureGuestRuntimeDirectories:          async(root: string, names: string[]) => names.map(name => `${ root }/${ name }`),
  removeGuestPathAtomic:                  async() => {},
  inspectGuestWorkspaceForCleanup:        async() => ({ remove: true }),
}));
vi.mock('../../../services/GuestWorkspaceClaim', () => ({ claimGuestWorkspace: async() => ({ release: async() => {} }) }));
vi.mock('../../../services/ContainerProviderFileTransport', async original => ({ ...await original<object>(),
  ContainerProviderFileTransport: { create: edges.createProviderFiles },
}));
vi.mock('@pkg/main/vmStorageRetention/ProviderCliCacheRuntime', () => ({ providerCliCacheRuntime: { liveSnapshots: { hold: vi.fn() }, fence: { admit: async() => ({ release: () => {} }) } } }));
vi.mock('@pkg/vault-broker', async original => ({ ...await original<object>(), usesContainerVaultAuthority: () => edges.vaultAuthority }));
vi.mock('../../../database/models/WorkFileClaimModel', () => ({ WorkFileClaimModel: { listActive: async() => [] } }));
vi.mock('../../../database/RedisClient', () => ({ redisClient: { set: async() => {}, del: async() => {}, scan: async() => ['0', []], onReady: () => {} } }));

const state = {
  messages: [],
  metadata: {
    action: 'use_tools', threadId: 'thread', wsChannel: 'sulla-desktop', agentId: 'agent', deviceId: 'device', userId: 'owner',
    llmModel: '', llmLocal: false, cycleComplete: false, waitingForUser: false, isSubAgent: false, subAgentDepth: 0,
    options: {}, currentNodeId: '', consecutiveSameNode: 0, iterations: 0, revisionCount: 0, maxIterationsReached: false,
    memory: { knowledgeBaseContext: '', chatSummariesContext: '' },
    subGraph: { state: 'completed', name: 'hierarchical', prompt: '', response: '' },
    finalSummary: '', finalState: 'running', returnTo: null,
    allowedToolNames: ['meta/ping'],
  },
} as unknown as BaseThreadState;

const SECRET_MOUNT = '/run/secrets/sulla-agent';
/** `ENV PATH` of services/sulla-agent/Dockerfile puts these ahead of the base image's PATH. */
const MEDIA_BINS = ['/opt/sulla-media/bin', '/opt/sulla-media/venv/bin'];
const NOT_CONNECTED = "Claude Code isn't connected in the vault";
const host = getMCPServerHost();

interface HttpReply { status: number; body: string }

/** node:http, because the agent suite blocks global fetch. */
function post(url: string, bearer?: string): Promise<HttpReply> {
  const body = '{"model":"claude-opus-5-6","messages":[]}';
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, {
      method:  'POST',
      agent:   false,
      headers: {
        'content-type':   'application/json',
        'content-length': Buffer.byteLength(body),
        ...(bearer ? { authorization: `Bearer ${ bearer }` } : {}),
      },
    }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk });
      response.once('error', reject);
      response.once('end', () => resolve({ status: response.statusCode ?? 0, body: text }));
    });
    request.once('error', reject);
    request.end(body);
  });
}

/** What the host relay does for a container: `http://<relay>/_sulla/<port>/x` reaches Desktop's `<port>/x`. */
function throughRelay(url: string): string {
  const match = /^http:\/\/[^/]+\/_sulla\/(\d+)(\/.*)?$/.exec(url);
  if (!match) throw new Error('Not a container relay URL');
  return `http://127.0.0.1:${ match[1] }${ match[2] ?? '' }`;
}

const endpoint = () => `http://127.0.0.1:${ host.listeningPort }/claude-code-bridge`;

function envEntries(entries: string[]): Record<string, string> {
  return Object.fromEntries(entries.map(entry => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]));
}

/** A Docker that accepts every guest command and reports the created container as running. */
class FakeGuest {
  readonly commands: string[][] = [];
  private readonly inputs = new Map<string[], Promise<string>>();
  private createArgs: string[] = [];

  constructor() {
    resetAgentContainerImageResolution();
    vi.stubEnv('SULLA_AGENT_IMAGE', 'fixture:v1');
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({})));
    edges.createProviderFiles.mockImplementation(async() => ({
      bindMount: `${ GUEST_PROVIDER_FILES_ROOT }/container-abcdefgh1234:${ CONTAINER_PROVIDER_FILES_PATH }:ro`, dispose: async() => {},
    }));
    edges.execFile.mockImplementation((_bin: string, argv: string[], _options: unknown, done: (error: null, out: string, err: string) => void) => {
      queueMicrotask(() => done(null, this.respond(argv.slice(2)), ''));
      return { stdin: new PassThrough() };
    });
    edges.spawn.mockImplementation((_command: string, argv: string[]) => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      const args = argv.slice(2);
      this.inputs.set(args, new Promise(resolve => child.stdin.once('data', chunk => resolve(String(chunk)))));
      const output = this.respond(args);
      if (!args.includes('--attach')) queueMicrotask(() => { child.stdout.write(output); child.emit('close', 0) });
      return child;
    });
  }

  /** Values passed for a repeated `docker create` flag. */
  createFlag(flag: string): string[] {
    return this.createArgs.flatMap((arg, index) => this.createArgs[index - 1] === flag ? [arg] : []);
  }

  containerEnv(name: string): string {
    return this.createFlag('--env').find(entry => entry.startsWith(`${ name }=`))?.slice(name.length + 1) ?? '';
  }

  /** The latest `docker exec` for the exec tool or a provider CLI, with what Desktop set on it and the environment line it sent on stdin. */
  async lastShell(from: 'exec tool' | 'provider'): Promise<{ argv: string[]; env: Record<string, string>; sentEnv: Record<string, string> }> {
    const [shell, marker] = from === 'provider' ? ['/bin/sh', 'sulla-provider'] : ['/bin/bash', '/bin/bash'];
    const args = this.commands.findLast(entry => entry[1] === 'exec' && entry.includes(marker))!;
    const start = args.indexOf(shell);
    const line = from === 'provider' ? await this.inputs.get(args)! : '';
    return {
      argv:    args.slice(start),
      env:     envEntries([...this.createFlag('--env'), ...args.slice(0, start).filter((_arg, index) => args[index - 1] === '--env')]),
      sentEnv: line ? JSON.parse(Buffer.from(line.trim(), 'base64').toString()) : {},
    };
  }

  private respond(args: string[]): string {
    this.commands.push(args);
    if (args.slice(0, 3).join(' ') === 'docker image inspect') {
      return JSON.stringify([{ Id: `sha256:${ '1'.repeat(64) }`, Config: { Labels: { 'com.sulla.agent.transport-version': '2' } } }]);
    }
    if (args.includes('sulla-provider-workspace-marker')) return '__SULLA_PROVIDER_LAYOUT_MISSING__';
    if (args.includes('sulla-guest-id') || args.join(' ').includes('id -u')) return '1000\n1000';
    if (args[0] === 'docker' && args[1] === 'create') { this.createArgs = args; return 'a'.repeat(64) }
    if (args[0] === 'docker' && args[1] === 'inspect') return JSON.stringify([this.inspect()]);
    return '';
  }

  private inspect() {
    const binds = this.createFlag('--volume');
    const tmpfs = Object.fromEntries(this.createFlag('--tmpfs').map(entry => [entry.slice(0, entry.indexOf(':')), entry.slice(entry.indexOf(':') + 1)]));
    const mounts = binds.map(bind => {
      const [source, destination, mode = 'rw'] = bind.split(':');
      return { Type: 'bind', Source: source, Destination: destination, RW: mode !== 'ro', Mode: mode, Propagation: 'rprivate' };
    });
    return {
      Id: 'a'.repeat(64), State: { Running: true, Status: 'running' }, HostConfig: { Binds: binds, Tmpfs: tmpfs },
      Mounts: [...mounts, ...Object.keys(tmpfs).map(destination => ({ Type: 'tmpfs', Destination: destination, RW: true }))],
    };
  }
}

/** The installed `claude` launcher, run as a real process ahead of a stand-in Claude CLI that reports what it was given. */
class NestedClaude {
  readonly root = mkdtempSync(path.join(tmpdir(), 'sulla-nested-claude-'));
  readonly launcher = path.join(this.root, 'secret', 'claude');
  private readonly cliDir = path.join(this.root, 'bin');
  private readonly configDir = path.join(this.root, 'empty-claude-config');
  /** Where the image keeps node and the real Claude CLI. */
  readonly basePath = [this.cliDir, path.dirname(process.execPath), '/usr/bin', '/bin'].join(':');

  async install(): Promise<void> {
    for (const dir of ['secret', 'bin', 'home', 'empty-claude-config']) mkdirSync(path.join(this.root, dir));
    writeFileSync(path.join(this.cliDir, 'claude'), [
      '#!/bin/sh',
      'printf \'%s\\n\' "args=$*" "token=$CLAUDE_CODE_OAUTH_TOKEN" "base=$ANTHROPIC_BASE_URL"',
    ].join('\n'));
    chmodSync(path.join(this.cliDir, 'claude'), 0o755);
    // Debian's /etc/profile resets PATH in the image; the CI host's does not, so the stock ~/.profile does it here.
    writeFileSync(path.join(this.root, 'home', '.profile'), `export PATH='${ this.basePath }'\n`);
    // The real install command, pointed at a scratch directory (no sudo here).
    const shim = new AgentContainerClaudeCliShim(async(args, input) => execFileSync(
      args[0],
      args.slice(1).map(arg => arg === '/dev/shm/sulla-agent-secrets/fixture' ? path.dirname(this.launcher) : arg.replaceAll('sudo ', '')),
      // The scratch directory stands in for the /run/secrets mount, inside the launcher too.
      { input: Buffer.from(Buffer.from(input ?? '', 'base64').toString().replaceAll('/run/secrets/', `${ this.root }/`)).toString('base64') },
    ));
    await shim.install('/dev/shm/sulla-agent-secrets/fixture', { uid: process.getuid!(), gid: process.getgid!() });
  }

  /** The container's session file, for shells that carry no session in their environment. */
  writeSession(session: string): void { writeFileSync(path.join(path.dirname(this.launcher), 'SULLA_TOOL_SESSION'), session) }

  /** Runs the login-profile command the launcher sent to the container, against this scratch home. */
  installLoginProfile(command: string[] | undefined): void {
    if (!command) return;
    const args = command.slice(command.indexOf('sh') + 1, -2)
      .map(arg => arg === '/home/sulla' ? path.join(this.root, 'home') : arg.replaceAll(SECRET_MOUNT, path.dirname(this.launcher)));
    execFileSync('sh', [...args, String(process.getuid!()), String(process.getgid!())]);
  }

  run(args: string[], env: Record<string, string>) { return this.exec([this.launcher, ...args], env) }

  /** Replays a shell Desktop started in the container: same argv, environment and stdin, on this machine's paths. */
  async replay(shell: Awaited<ReturnType<FakeGuest['lastShell']>>, bridgeUrl: string) {
    const local = (text: string) => text
      .replaceAll(SECRET_MOUNT, path.dirname(this.launcher))
      .replaceAll('/mnt/data/npm-global/bin', this.basePath)
      .replaceAll(bridgeUrl, throughRelay(bridgeUrl));
    const localEnv = (env: Record<string, string>) => Object.fromEntries(Object.entries(env).map(([key, value]) => [key, local(value)]));
    return this.exec(shell.argv.map(local), {
      PATH: [...MEDIA_BINS, this.basePath].join(':'), ...localEnv(shell.env), HOME: path.join(this.root, 'home'),
    }, `${ Buffer.from(JSON.stringify(localEnv(shell.sentEnv))).toString('base64') }\n`);
  }

  private async exec(argv: string[], env: Record<string, string>, input = ''): Promise<{ code: number | null; stdout: string; stderr: string; seen: Record<string, string> }> {
    const { spawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    return new Promise((resolve, reject) => {
      const child = spawn(argv[0], argv.slice(1), {
        env: {
          PATH:              `${ path.dirname(this.launcher) }:${ this.basePath }`,
          HOME:              path.join(this.root, 'home'),
          TMPDIR:            path.join(this.root, 'home'),
          CLAUDE_CONFIG_DIR: this.configDir,
          ...env,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stdin.on('error', () => {});
      child.stdin.end(input);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk });
      child.stderr.on('data', chunk => { stderr += chunk });
      child.once('error', reject);
      child.once('close', code => resolve({
        code, stdout: stdout.trim(), stderr: stderr.trim(), seen: Object.fromEntries(stdout.split('\n').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])),
      }));
    });
  }

  filesContaining(secret: string): string[] {
    return (readdirSync(this.root, { recursive: true }) as string[])
      .map(name => path.join(this.root, name))
      .filter(file => statSync(file).isFile() && readFileSync(file, 'utf8').includes(secret));
  }

  dispose(): void { rmSync(this.root, { recursive: true, force: true }) }
}

describe('nested claude in an agent container signs in through the vault', () => {
  let guest: FakeGuest;
  let nested: NestedClaude;
  let lifecycle: AgentContainerLifecycle | undefined;
  let session: string;
  let spies: { mockRestore(): void }[];
  let vaultEvents: string[];
  let accounts: { account_id: string; connected: boolean }[];

  beforeEach(async() => {
    vaultEvents = [];
    accounts = [{ account_id: 'oauth', connected: true }];
    edges.vaultAuthority = false;
    guest = new FakeGuest();
    nested = new NestedClaude();
    await nested.install();
    await host.start();
    const integrations = getIntegrationService();
    const register = vi.spyOn(host, 'registerLifecycleSession');
    spies = [
      register,
      vi.spyOn(integrations, 'getAccounts').mockImplementation(async() => accounts as any),
      vi.spyOn(integrations, 'getActiveAccountId').mockImplementation(async integration => {
        if (integration === 'codex') return 'codex-account';
        if (integration === 'claude-code' && accounts.length) return accounts[0].account_id;
        throw new Error(`No local vault account is configured for ${ integration }`);
      }),
      vi.spyOn(integrations, 'getMetadataValues').mockResolvedValue([]),
      vi.spyOn(getOAuthService(), 'ensureVaultTokenFresh').mockImplementation(async(integration, account) => { vaultEvents.push(`refresh ${ integration }/${ account }`) }),
      vi.spyOn(configuredVaultBrokerProvider, 'requireConfiguredCredentialBroker').mockReturnValue({
        requestFor:            (_context: unknown, request: unknown) => request,
        executeProviderStream: async(request: { ref: { integrationId: string; accountId: string } }, _signal: unknown, _callId: string, onSent?: () => void) => {
          onSent?.();
          vaultEvents.push(`call ${ request.ref.integrationId }/${ request.ref.accountId }`);
          return new Response('data: ok\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      } as any),
    ];
    lifecycle = await createAgentContainerLifecycle({
      kind: 'delegated', jobId: 'job1', taskIndex: 0, state, provider: 'codex', persistenceKey: 'delegated:job1:0',
    } as any, {
      startAdmission: { waitUntilAwake: async() => undefined, admit: async(_kind: unknown, _state: unknown, _signal: unknown, start: (signal: AbortSignal) => unknown) => start(new AbortController().signal) },
      preparation:    {
        ensureAgentImage: async() => ({ image: 'fixture:v1', version: '2' as const }),
        ensureHostRelay:  async() => undefined,
        guestExec:        async() => ({ stdout: '', stderr: '' }),
      },
      containerEvents: { subscribe: () => () => {} },
    } as any);
    session = register.mock.results[0].value.id;
    nested.writeSession(session);
    nested.installLoginProfile(guest.commands.find(args => args.includes('sulla-claude-login-profile')));
    edges.vaultAuthority = true;
  });

  afterEach(async() => {
    edges.vaultAuthority = false;
    await lifecycle?.close().catch(() => undefined);
    lifecycle = undefined;
    await host.stop();
    for (const spy of spies) spy.mockRestore();
    nested.dispose();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetAgentContainerImageResolution();
  });

  const containerEnv = () => ({
    SULLA_TOOL_SESSION:      session,
    SULLA_CLAUDE_BRIDGE_URL: throughRelay(guest.containerEnv('SULLA_CLAUDE_BRIDGE_URL')),
  });

  /** Runs a command the way a Codex agent's CLI process is started in the container. */
  const fromCodex = async(executable: string, args: string[]) => {
    await lifecycle!.execute(async() => {
      const transport = getProviderExecutionTransport();
      const context = await transport.context({ provider: 'codex', conversationId: 'thread' });
      transport.spawn({ context, providerCommand: { executable, args } });
    });
    return nested.replay(await guest.lastShell('provider'), guest.containerEnv('SULLA_CLAUDE_BRIDGE_URL'));
  };
  /** Runs a command the way the Sulla exec tool does. */
  const fromExecTool = async(command: string) => {
    await lifecycle!.execute(() => runCommand(command, []));
    return nested.replay(await guest.lastShell('exec tool'), guest.containerEnv('SULLA_CLAUDE_BRIDGE_URL'));
  };

  // Story: `claude -p` started inside an agent container with a fresh config directory is signed in through the vault, so agents never need a separate Claude login
  // Asked: 2026-12-30 · Source: Memory/sulla/container-claude-vault-auth/BUG.md (A1)
  // Catches: "Not logged in" in a nested run, a call that skips the vault account or its token refresh, or the capability reaching disk or the command line
  it('runs with a working vault-backed capability that is never on disk or in the arguments', async() => {
    const result = await nested.run(['-p', 'say ok'], containerEnv());

    expect(result).toMatchObject({ code: 0, stderr: '', seen: { args: '-p say ok' } });
    expect(result.seen.token).toBeTruthy();
    expect(nested.filesContaining(result.seen.token)).toEqual([]);

    const model = await post(`${ throughRelay(result.seen.base) }/v1/messages`, result.seen.token);
    expect(model.status).toBe(200);
    expect(vaultEvents).toEqual(['refresh claude-code/oauth', 'call claude-code/oauth']);
  });

  // Story: same as above, from the agent's own shells
  // Asked: 2026-12-30 · Source: BUG.md (A1)
  // Catches: the launcher missing from the container's secret mount, or a shell (a login shell resets PATH) where plain `claude` skips it
  it('is what plain claude means in the exec tool and in a Codex agent\'s login shell', async() => {
    const install = guest.commands.find(args => args.includes('sulla-claude-shim'))!;
    const secretDir = install[install.indexOf('sulla-claude-shim') + 1];
    expect(guest.createFlag('--volume')).toContain(`${ secretDir }:${ SECRET_MOUNT }:ro`);

    expect(await fromExecTool('command -v claude')).toMatchObject({ code: 0, stdout: nested.launcher });
    expect(await fromCodex('bash', ['-lc', 'command -v claude'])).toMatchObject({ code: 0, stdout: nested.launcher });

    const login = await fromCodex('bash', ['-lc', 'claude -p "say ok"']);
    expect(login).toMatchObject({ code: 0, stderr: '', seen: { args: '-p say ok' } });
    expect(login.seen.token).toBeTruthy();
  });

  // Story: same as above, from a yarn or npm script
  // Asked: 2026-12-30 · Source: BUG.md (A1), Opus review of #4839
  // Catches: the launcher finding its session only when it is the first PATH entry; script runners put node_modules/.bin ahead of it
  it('signs in when a script runner has put its own directory first on PATH', async() => {
    const result = await nested.run(['-p', 'say ok'], {
      SULLA_CLAUDE_BRIDGE_URL: containerEnv().SULLA_CLAUDE_BRIDGE_URL,
      PATH:                    `/workspace/node_modules/.bin:${ path.dirname(nested.launcher) }:${ nested.basePath }`,
    });
    expect(result).toMatchObject({ code: 0, stderr: '', seen: { args: '-p say ok' } });
    expect(result.seen.token).toBeTruthy();
  });

  // Story: agents keep the media tools (whisper, segmentation, their Python) the agent image puts on PATH
  // Asked: 2026-12-30 · Source: Coding Manager, from the Opus review of #4839
  // Catches: Desktop replacing the image's PATH with a fixed list when no pinned CLI sets one
  it('leaves the image\'s media tools on PATH', async() => {
    const { stdout } = await fromCodex('printenv', ['PATH']);
    expect(stdout.split(':')).toEqual(expect.arrayContaining(MEDIA_BINS));
  });

  // Story: with Claude Code off in the vault, a nested claude stops at once with a message that says so
  // Asked: 2026-12-30 · Source: BUG.md (A4)
  // Catches: a hang, a generic error, or Claude starting without a credential. A timeout would print a different message.
  // Run from the exec tool and a Codex agent: inside a Claude Code run the shell already carries that run's own capability.
  it.each([
    ['no Claude Code account', []],
    ['a disconnected Claude Code account', [{ account_id: 'oauth', connected: false }]],
  ])('stops with the not-connected message for %s', async(_case, vaultAccounts) => {
    accounts = vaultAccounts;
    const denied = { code: 1, stdout: '', stderr: NOT_CONNECTED };
    expect(await fromExecTool('claude -p "say ok"')).toMatchObject(denied);
    expect(await fromCodex('claude', ['-p', 'say ok'])).toMatchObject(denied);
  });

  // Story: only the agent container's own session can use the vault's Claude sign-in
  // Asked: 2026-12-30 · Source: BUG.md (A5)
  // Catches: a missing, unknown or non-container session being handed a capability
  it('refuses callers without a live container session', async() => {
    const desktop = host.registerSession(state, 60_000);
    expect((await post(endpoint())).status).toBe(401);
    expect((await post(endpoint(), 'unknown-session')).status).toBe(401);
    expect((await post(endpoint(), desktop.id)).status).toBe(403);
  });

  // Story: same as above, at the bridge a nested claude talks to
  // Asked: 2026-12-30 · Source: BUG.md (A5)
  // Catches: a caller who knows the bridge address reaching the vault account without the capability
  it('refuses a wrong or missing capability before the vault is called', async() => {
    const { baseUrl } = JSON.parse((await post(endpoint(), session)).body);
    for (const capability of ['wrong-capability', undefined]) {
      const denied = await post(`${ throughRelay(baseUrl) }/v1/messages`, capability);
      expect(denied.status).toBe(401);
      expect(denied.body).toContain('invalid_bridge_capability');
    }
    expect(vaultEvents).toEqual([]);
  });

  // Story: several nested claude runs at once share one sign-in per container
  // Asked: 2026-12-30 · Source: Coding Manager brief for #4839 (break-it)
  // Catches: parallel starts each opening their own bridge
  it('gives parallel requests the same capability', async() => {
    const [first, second] = await Promise.all([post(endpoint(), session), post(endpoint(), session)]);
    expect(first.status).toBe(200);
    expect(JSON.parse(second.body)).toEqual(JSON.parse(first.body));
  });

  // Story: when an agent's container ends, its Claude access ends with it
  // Asked: 2026-12-30 · Source: Coding Manager brief for #4839 (break-it)
  // Catches: a closed job's session or already issued capability still reaching the vault account
  it('ends the session, the capability and the pool when the container closes', async() => {
    const { baseUrl, capability } = JSON.parse((await post(endpoint(), session)).body);
    const binding = agentContainerRuntimeRegistry.require(host.peekToolSession(session)!.executionContext!);
    expect(agentContainerRuntimeRegistry.providerBridgePool(binding)).toBeDefined();

    await lifecycle!.close();

    expect(agentContainerRuntimeRegistry.providerBridgePool(binding)).toBeUndefined();
    expect((await post(endpoint(), session)).status).toBe(401);
    const late = await post(`${ throughRelay(baseUrl) }/v1/messages`, capability).then(reply => reply.status, () => 'closed');
    expect([401, 'closed']).toContain(late);
    expect(vaultEvents).toEqual([]);
  });
});

describe('the Claude bridge endpoint after a container lifecycle ends', () => {
  const binding: AgentContainerRuntimeBinding = {
    podId: 'sulla-agent-ended-0', subject: 'owner', agentId: 'agent', threadId: 'thread', jobId: 'ended', taskIndex: 0, deviceId: 'device', workspacePath: '/workspace',
  };
  const create = vi.fn(async() => ({ config: { baseUrl: 'http://relay/x', environment: { CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-capability' } } }) as any);
  let unregister: () => void;
  let unregisterPool: () => void;
  let session: string;

  beforeEach(async() => {
    create.mockClear();
    await host.start();
    unregister = agentContainerRuntimeRegistry.register(binding);
    unregisterPool = agentContainerRuntimeRegistry.registerProviderBridgePool(binding, new ProviderBridgeLeasePool({ runProvider: 'codex', pinFor: () => undefined, create }), 'http://relay/claude-code-bridge');
    session = host.registerSession(state, 60_000, binding).id;
  });
  afterEach(async() => { unregister(); await host.stop() });

  // Story: when an agent's container ends, its Claude access ends with it
  // Asked: 2026-12-30 · Source: Coding Manager brief for #4839 (break-it)
  // Catches: a session that briefly outlives its container still being handed a capability
  it('answers 410 once the bridge pool is unregistered', async() => {
    expect((await post(endpoint(), session)).status).toBe(200);
    unregisterPool();
    expect((await post(endpoint(), session)).status).toBe(410);
  });

  // Story: same as above
  // Catches: a capability issued for a container that is no longer registered
  it('answers 410 and hands out nothing once the container itself is unregistered', async() => {
    unregister();
    const reply = await post(endpoint(), session);
    expect(reply.status).toBe(410);
    expect(reply.body).not.toContain('synthetic-capability');
    expect(create).not.toHaveBeenCalled();
  });

  // Story: a child run started after the parent agent's job ends must stop working
  // Asked: 2026-12-30 · Source: Jonathon via Product Owner, BUG.md (break-it)
  // Catches: a capability handed out because the container ended while its sign-in was still being prepared
  it('answers 410 and hands out nothing when the container ends while the capability is being created', async() => {
    const issued = await create();
    let finishCreate!: () => void;
    const creating = new Promise<void>(started => {
      create.mockImplementationOnce(() => {
        started();
        return new Promise(resolve => { finishCreate = () => resolve(issued) });
      });
    });
    const pending = post(endpoint(), session);
    await creating;
    unregister();
    finishCreate();

    const reply = await pending;
    expect(reply.status).toBe(410);
    expect(reply.body).not.toContain('synthetic-capability');
  });
});
