// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AsyncLocalStorage } from 'node:async_hooks';
import * as childProcess from 'node:child_process';
import * as path from 'node:path';

import { buildRemoteKillCommand } from './claudeLaunchCommand';

import paths from '@pkg/utils/paths';

import type { BaseThreadState } from '../nodes/Graph';

export type ProviderRuntime = 'guest' | 'container';
export type ProviderName = 'claude-code' | 'codex' | 'antigravity';

/**
 * Authentication is deliberately opaque at the transport boundary. Container
 * transports must broker provider authentication themselves; provider
 * services never receive a credential file or token to copy into a container.
 */
export type ProviderTransportAuth =
  | { kind: 'guest-host' }
  | { kind: 'broker'; opaqueConfigRef: string };

export interface ProviderCliOpaqueConfig {
  opaqueConfigRef:       string;
  baseUrl:               string;
  environment:           Readonly<Record<string, string>>;
  codexConfigOverrides?: readonly string[];
}

export interface ProviderCliToolConfig {
  opaqueConfigRef:       string;
  claudeConfigPath?:     string;
  codexConfigOverrides?: readonly string[];
  mcpUrl?:               string;
  environment?:          Readonly<Record<string, string>>;
}

export interface ProviderTransportContext {
  runtime:        ProviderRuntime;
  provider:       ProviderName;
  conversationId: string;
  workspaceRoot?: string;
  auth:           ProviderTransportAuth;
  session?: {
    providerSessionId?:       string;
    toolSessionId?:           string;
    /** Provider-visible broker material; Desktop treats both as opaque. */
    opaqueProviderConfigRef?: string;
    opaqueToolConfigRef?:     string;
    providerConfig?:          ProviderCliOpaqueConfig;
    toolConfig?:              ProviderCliToolConfig;
  };
}

export interface ProviderCommand {
  executable: string;
  args:       string[];
  /** Capability-only additions. Container adapters must never merge Desktop process.env. */
  env?:       NodeJS.ProcessEnv;
  cwd?:       string;
}

export interface ProviderProcessLaunch {
  context:         ProviderTransportContext;
  /** Canonical provider command. A container transport executes this form. */
  providerCommand: ProviderCommand;
  /** Existing Desktop guest launch. Omitted entirely for container requests. */
  guestCommand?:    ProviderCommand;
  stdio?:          childProcess.StdioOptions;
}

export interface ProviderTerminationRequest {
  context:        ProviderTransportContext;
  process:        childProcess.ChildProcessWithoutNullStreams;
  signal:         'TERM' | 'KILL' | 'INT';
  remotePidFile?: string;
  remotePid?:     number;
  /**
   * Reject unless the remote process is confirmed gone. Used where resuming
   * with the old process still alive is unsafe (the background-hold handoff).
   * Without it, termination stays best-effort and never rejects.
   */
  confirm?:       boolean;
}

/**
 * Exit codes of buildRemoteKillCommand that mean the process is gone: 0 (gone,
 * or the pidfile now names a different process) and 2 (no readable pidfile).
 * 3 (kill failed) and 4 (still alive after KILL) are unconfirmed.
 */
export function remoteKillConfirmed(code: number | null): boolean {
  return code === 0 || code === 2;
}

export type ProviderFilePurpose = 'attachment' | 'mcp-config' | 'system-prompt';

export interface ProviderFileRequest {
  context:       ProviderTransportContext;
  purpose:       ProviderFilePurpose;
  suggestedName: string;
  data:          string | Buffer;
  mode?:         number;
}

export interface ProviderFileRef {
  /** Path as seen by the provider process, not necessarily the Desktop path. */
  path: string;
  dispose(): void;
}

export interface ProviderFileTransport {
  write(request: ProviderFileRequest): Promise<ProviderFileRef>;
}

/**
 * Process/file/session seam used by the canonical Desktop provider loop.
 * Implementations may relocate CLI execution, but may not parse or reinterpret
 * provider output: ClaudeCodeService and CodexService remain the sole parsers.
 */
export interface ProviderExecutionTransport {
  readonly runtime: ProviderRuntime;
  context(input: {
    provider:           ProviderName;
    /** Model the CLI is launched with (`--model`); scopes the provider bridge lease. */
    model?:             string;
    conversationId:     string;
    state?:             BaseThreadState;
    providerSessionId?: string;
    toolSessionId?:     string;
  }): ProviderTransportContext | Promise<ProviderTransportContext>;
  spawn(request: ProviderProcessLaunch): childProcess.ChildProcessWithoutNullStreams;
  terminate(request: ProviderTerminationRequest): void | Promise<void>;
  readonly files: ProviderFileTransport;
}

export interface GuestRuntimeFilePort {
  createProviderFileDirectory(prefix: string): Promise<string>;
  writeFileAtomic(target: string, data: string | Buffer, mode: number): Promise<void>;
  removePathAtomic(target: string): Promise<void>;
}

/**
 * Performs guest runtime file operations through GuestRuntimeTransport, loaded on first use.
 * The transport pulls in Electron-host runtime state modules, so a static import would drag
 * them into every graph that loads ProviderExecutionTransport, including the sulla-tools
 * container image.
 */
export class LazyGuestRuntimeFilePort implements GuestRuntimeFilePort {
  async createProviderFileDirectory(prefix: string): Promise<string> {
    const { createGuestRuntimeDirectory, GUEST_PROVIDER_FILES_ROOT } = await import('../services/GuestRuntimeTransport');

    return createGuestRuntimeDirectory(GUEST_PROVIDER_FILES_ROOT, prefix);
  }

  async writeFileAtomic(target: string, data: string | Buffer, mode = 0o600): Promise<void> {
    const { writeGuestFileAtomic } = await import('../services/GuestRuntimeTransport');

    return writeGuestFileAtomic(target, data, mode);
  }

  async removePathAtomic(target: string): Promise<void> {
    const { removeGuestPathAtomic } = await import('../services/GuestRuntimeTransport');

    return removeGuestPathAtomic(target);
  }
}

export class GuestProviderFileTransport implements ProviderFileTransport {
  constructor(
    private readonly guestFiles: GuestRuntimeFilePort = new LazyGuestRuntimeFilePort(),
  ) {}

  async write(request: ProviderFileRequest): Promise<ProviderFileRef> {
    const dir = await this.guestFiles.createProviderFileDirectory('file-');
    const safeName = request.suggestedName.replace(/[^a-zA-Z0-9_.-]/g, '-');
    const target = path.posix.join(dir, safeName || 'provider-file');
    this.assertInside(dir, target);
    await this.guestFiles.writeFileAtomic(target, request.data, request.mode ?? 0o600);
    let disposed = false;

    return {
      path: target,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        this.guestFiles.removePathAtomic(dir).catch(() => { /* already removed */ });
      },
    };
  }

  private assertInside(root: string, candidate: string): void {
    const relative = path.relative(path.resolve(root), path.resolve(candidate));
    if (path.isAbsolute(relative) || relative.split(path.sep).includes('..')) {
      throw new Error(`Provider file escaped its bounded workspace: ${ candidate }`);
    }
  }
}

export class GuestProviderExecutionTransport implements ProviderExecutionTransport {
  readonly runtime = 'guest' as const;

  constructor(
    readonly files: ProviderFileTransport = new GuestProviderFileTransport(),
  ) {}

  context(input: Parameters<ProviderExecutionTransport['context']>[0]): ProviderTransportContext {
    return {
      runtime:        'guest',
      provider:       input.provider,
      conversationId: input.conversationId,
      auth:           { kind: 'guest-host' },
      session:        {
        providerSessionId: input.providerSessionId,
        toolSessionId:     input.toolSessionId,
      },
    };
  }

  spawn(request: ProviderProcessLaunch): childProcess.ChildProcessWithoutNullStreams {
    const command = request.guestCommand;
    if (!command) throw new Error('Guest provider transport requires a guest launch command');

    return childProcess.spawn(command.executable, command.args, {
      cwd:   command.cwd,
      env:   command.env,
      stdio: request.stdio,
    }) as childProcess.ChildProcessWithoutNullStreams;
  }

  terminate(request: ProviderTerminationRequest): Promise<void> | void {
    const remoteCommand = request.remotePidFile
      ? buildRemoteKillCommand(request.remotePidFile, request.signal === 'INT' ? 'TERM' : request.signal)
      : request.remotePid
        ? `kill -${ request.signal } ${ request.remotePid }`
        : '';
    if (!remoteCommand) {
      try { request.process.kill(`SIG${ request.signal }`) } catch { /* already dead */ }
      return;
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        if (error && request.confirm) reject(error);
        else resolve();
      };
      try {
        const proc = childProcess.spawn(paths.sullaRuntime, ['exec', '--', 'sh', '-c', remoteCommand], {
          env:      { ...process.env, TERM: 'dumb' },
          stdio:    'ignore',
          detached: true,
        });
        proc.once('error', error => finish(error));
        proc.once('close', (code: number | null) => finish(remoteKillConfirmed(code) ? undefined : new Error(`remote kill exited with code ${ code }`)));
        proc.unref();
      } catch (error) {
        finish(error as Error);
      }
    });
  }
}

const transportScope = new AsyncLocalStorage<ProviderExecutionTransport>();
const guestTransport = new GuestProviderExecutionTransport();

/** Bind one lifecycle-owned transport to a canonical Desktop graph execution. */
export function withProviderExecutionTransport<T>(transport: ProviderExecutionTransport, action: () => T): T {
  return transportScope.run(transport, action);
}

/** Run work outside any inherited transport scope (a foreign turn's transport must never leak in). */
export function withoutProviderExecutionTransport<T>(action: () => T): T {
  return transportScope.exit(action);
}

/** True when an ambient lifecycle-owned transport is bound to this async context. */
export function hasProviderExecutionTransportScope(): boolean {
  return transportScope.getStore() !== undefined;
}

/** VM behavior remains the default until the container lifecycle owner opts in. */
export function getProviderExecutionTransport(): ProviderExecutionTransport {
  return transportScope.getStore() ?? guestTransport;
}

export function requireBrokeredContainerAuth(context: ProviderTransportContext): ProviderCliOpaqueConfig | undefined {
  if (context.runtime !== 'container') return undefined;
  if (context.auth.kind !== 'broker' || !context.auth.opaqueConfigRef.trim()) {
    throw new Error(`Container ${ context.provider } execution requires opaque broker authentication`);
  }
  const config = context.session?.providerConfig;
  if (config?.opaqueConfigRef !== context.auth.opaqueConfigRef ||
      context.session?.opaqueProviderConfigRef !== config.opaqueConfigRef) {
    throw new Error(`Container ${ context.provider } execution requires a matching opaque provider config`);
  }
  let parsed: URL;
  try {
    parsed = new URL(config.baseUrl);
  } catch {
    throw new Error(`Container ${ context.provider } broker returned an invalid base URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Container ${ context.provider } broker returned an unsupported base URL`);
  }

  const keys = Object.keys(config.environment).sort();
  const allowedSets = context.provider === 'codex'
    ? [['SULLA_PROVIDER_BRIDGE_TOKEN']]
    : context.provider === 'antigravity'
      ? [[]]
      : [
        ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'],
        ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN'],
      ];
  const matchesAllowedSet = allowedSets.some(allowed =>
    keys.length === allowed.length && keys.every((key, index) => key === allowed[index]));
  if (!matchesAllowedSet ||
      keys.some(key => !config.environment[key])) {
    throw new Error(`Container ${ context.provider } broker environment violates the provider allowlist`);
  }
  if (context.provider === 'claude-code' && config.environment.ANTHROPIC_BASE_URL !== config.baseUrl) {
    throw new Error('Container Claude broker base URL mismatch');
  }
  if (context.provider === 'codex' && !parsed.pathname.endsWith('/v1')) {
    throw new Error('Container Codex broker base URL must end in /v1');
  }
  if (context.provider === 'codex' &&
      (!config.codexConfigOverrides?.length || config.codexConfigOverrides.some(value => !value || /[\r\n\0]/.test(value)))) {
    throw new Error('Container Codex broker must provide bounded config overrides');
  }
  if ((context.provider === 'claude-code' || context.provider === 'antigravity') && config.codexConfigOverrides?.length) {
    throw new Error(`Container ${ context.provider } broker returned Codex-only configuration`);
  }

  return config;
}

export function requireContainerToolConfig(context: ProviderTransportContext): ProviderCliToolConfig | undefined {
  if (context.runtime !== 'container') return undefined;
  const config = context.session?.toolConfig;
  if (!config || !context.session?.opaqueToolConfigRef ||
      config.opaqueConfigRef !== context.session.opaqueToolConfigRef) {
    throw new Error(`Container ${ context.provider } execution requires a matching opaque tool config`);
  }
  if (context.provider === 'claude-code') {
    if (!config.claudeConfigPath || config.codexConfigOverrides?.length ||
        Object.keys(config.environment ?? {}).sort().join(',') !== 'SULLA_MCP_SESSION_TOKEN,SULLA_TOOL_SESSION' ||
        Object.values(config.environment ?? {}).some(value => !value)) {
      throw new Error('Container Claude tool config requires a provider-visible MCP config path');
    }
  } else if (context.provider === 'antigravity') {
    let validMcpUrl = false;
    try {
      const parsed = new URL(config.mcpUrl ?? '');
      validMcpUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch { /* invalid URL rejected below */ }
    if (!validMcpUrl || config.claudeConfigPath || config.codexConfigOverrides?.length ||
        Object.keys(config.environment ?? {}).sort().join(',') !== 'SULLA_MCP_SESSION_TOKEN,SULLA_TOOL_SESSION' ||
        Object.values(config.environment ?? {}).some(value => !value)) {
      throw new Error('Container Antigravity tool config requires a bounded MCP relay URL');
    }
  } else if (!config.codexConfigOverrides?.length || config.claudeConfigPath ||
      config.codexConfigOverrides.some(value => !value || /[\r\n\0]/.test(value)) ||
      Object.keys(config.environment ?? {}).sort().join(',') !== 'SULLA_MCP_SESSION_TOKEN,SULLA_TOOL_SESSION' ||
      Object.values(config.environment ?? {}).some(value => !value)) {
    throw new Error('Container Codex tool config requires bounded MCP config overrides');
  }

  return config;
}
