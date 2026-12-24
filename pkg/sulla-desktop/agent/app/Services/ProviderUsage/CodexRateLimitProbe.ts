// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as childProcess from 'node:child_process';
import * as readline from 'node:readline';

import type { ProviderExecutionTransport, ProviderProcessLaunch, ProviderTransportContext } from '../../../languagemodels/ProviderExecutionTransport';
import { requireBrokeredContainerAuth } from '../../../languagemodels/ProviderExecutionTransport';
import type { CodexExecutionAuth } from '../../../languagemodels/codexExecutionAuth';
import type { UsageLimitSnapshot } from './ProviderUsageTypes';
import { CodexLimitNormalizer } from './ProviderLimitNormalizers';
import { buildRemotePidRecordCommand, newRemotePidFile } from '../../../languagemodels/claudeLaunchCommand';
import { CODEX_SAFE_DEFAULT_MODEL } from '../../../languagemodels/CodexModelResolver';
import { ModelCliStartAdmission } from '../../../languagemodels/ModelCliStartAdmission';
import Logging from '@pkg/utils/logging';

type CodexAuthResolver = (input: { conversationId: string }) => Promise<CodexExecutionAuth>;
type JsonRpcPending = { resolve(value: unknown): void; reject(error: Error): void };

class CodexAppServerAuthRequiredError extends Error {
  constructor() {
    super('Codex app-server account authentication is required to read rate limits.');
    this.name = 'CodexAppServerAuthRequiredError';
  }
}

class CodexAppServerStdioSession {
  private readonly lines: readline.Interface;
  private readonly pending = new Map<number, JsonRpcPending>();
  private nextId = 1;

  constructor(private readonly process: childProcess.ChildProcessWithoutNullStreams) {
    this.lines = readline.createInterface({ input: process.stdout, crlfDelay: Infinity });
    process.stderr.resume();
    this.lines.on('line', (line) => this.receive(line));
    process.once('error', (error) => this.failAll(error));
    process.once('close', (code, signal) => {
      this.failAll(new Error(`Codex app-server exited before a response (${code ?? signal ?? 'unknown'}).`));
    });
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.process.stdin.write(payload, (error) => {
        if (!error) return;
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.process.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  dispose(): void {
    this.lines.close();
    this.failAll(new Error('Codex app-server session closed.'));
  }

  private receive(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!this.isObject(message) || typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (this.isObject(message.error)) {
      const authRequired = Number(message.error.code) === -32600 && typeof message.error.message === 'string' &&
        /codex account authentication required to read rate limits/i.test(message.error.message);
      pending.reject(authRequired ? new CodexAppServerAuthRequiredError() : new Error('Codex app-server request failed.'));
    }
    else pending.resolve(message.result);
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private isObject(value: unknown): value is Record<string, any> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}

export class CodexRateLimitProbe {
  private bridgeSkipLogged = false;
  private authRequiredLogged = false;
  private readonly loggedFailures = new Set<string>();

  constructor(
    private readonly normalizer: CodexLimitNormalizer,
    private readonly transportProvider: () => ProviderExecutionTransport,
    private readonly resolveAuth: CodexAuthResolver,
    private readonly runtimePath: () => string,
    private readonly now: () => Date,
    private readonly admission: ModelCliStartAdmission = new ModelCliStartAdmission(),
    private readonly timeoutMs = 15_000,
  ) {}

  async capture(): Promise<UsageLimitSnapshot | null> {
    const transport = this.transportProvider();
    const conversationId = `codex-quota-probe-${this.now().getTime()}`;
    let context: ProviderTransportContext | undefined;
    let auth: CodexExecutionAuth | undefined;
    let process: childProcess.ChildProcessWithoutNullStreams | undefined;
    let session: CodexAppServerStdioSession | undefined;
    let pidFile: string | undefined;
    let timeout: NodeJS.Timeout | undefined;
    try {
      context = await transport.context({
        provider: 'codex',
        model: CODEX_SAFE_DEFAULT_MODEL,
        conversationId,
      });
      const launch = await this.launch(transport, context, conversationId);
      auth = launch.auth;
      pidFile = launch.pidFile;
      if (launch.bridgeMode) {
        if (!this.bridgeSkipLogged) {
          this.bridgeSkipLogged = true;
          Logging.background.info('[CodexRateLimitProbe] App-server rate-limit probe skipped; Codex is using the provider bridge.');
        }
        return null;
      }
      process = await this.admission.start(AbortSignal.timeout(this.timeoutMs), 'automatic', () => transport.spawn(launch.request));
      session = new CodexAppServerStdioSession(process);
      const response = await Promise.race([
        this.readRateLimits(session),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('Codex app-server quota probe timed out.')), this.timeoutMs);
        }),
      ]);
      return this.normalizer.normalize(response);
    } catch (error) {
      if (error instanceof CodexAppServerAuthRequiredError) {
        if (!this.authRequiredLogged) {
          this.authRequiredLogged = true;
          Logging.background.warn('[CodexRateLimitProbe] App-server rate-limit read requires Codex account authentication; no snapshot was captured.');
        }
      } else {
        // Never fail silently: name each distinct failure once so a missing reading is explainable.
        const reason = error instanceof Error ? `${ error.name }: ${ error.message }`.slice(0, 200) : 'unknown error';
        if (!this.loggedFailures.has(reason) && this.loggedFailures.size < 20) {
          this.loggedFailures.add(reason);
          Logging.background.warn(`[CodexRateLimitProbe] App-server rate-limit probe failed; no snapshot was captured (${ reason }).`);
        }
      }
      return null;
    } finally {
      if (timeout) clearTimeout(timeout);
      session?.dispose();
      if (context && process) {
        try {
          await transport.terminate({
            context,
            process,
            signal: 'KILL',
            ...(pidFile ? { remotePidFile: pidFile } : {}),
          });
        } catch {
          try { process.kill('SIGKILL'); } catch { /* already exited */ }
        }
      }
      auth?.dispose();
    }
  }

  private async readRateLimits(session: CodexAppServerStdioSession): Promise<unknown> {
    await session.request('initialize', {
      clientInfo: { name: 'sulla-desktop-quota-probe', version: '1.0.0' },
      capabilities: {},
    });
    session.notify('initialized', {});
    return session.request('account/rateLimits/read', {});
  }

  private async launch(
    transport: ProviderExecutionTransport,
    context: ProviderTransportContext,
    conversationId: string,
  ): Promise<{ request: ProviderProcessLaunch; auth?: CodexExecutionAuth; pidFile?: string; bridgeMode: boolean }> {
    let auth: CodexExecutionAuth | undefined;
    try {
      const providerConfig = requireBrokeredContainerAuth(context);
      auth = context.runtime === 'guest' ? await this.resolveAuth({ conversationId }) : undefined;
      const configOverrides = context.runtime === 'guest'
        ? auth?.codexConfigOverrides ?? []
        : providerConfig?.codexConfigOverrides ?? [];
      const bridgeMode = configOverrides.some((override) => /model_providers\.sulla(?:\.|=|$)/i.test(override));
      const environment = context.runtime === 'guest'
        ? auth?.environment ?? {}
        : providerConfig?.environment ?? {};
      const args = ['app-server', ...configOverrides.flatMap((override) => ['-c', override])];
      const providerCommand = {
        executable: 'codex',
        args,
        env: Object.keys(environment).length ? { ...environment } : undefined,
      };
      if (context.runtime === 'container') {
        return { request: { context, providerCommand, stdio: ['pipe', 'pipe', 'pipe'] as childProcess.StdioOptions }, bridgeMode };
      }

      const pidFile = newRemotePidFile('sulla-codex-quota');
      const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
      const environmentExports = Object.entries(environment)
        .map(([key, value]) => ` ${key}=${quote(value)}`)
        .join('');
      const configArgs = configOverrides.map((override) => ` -c ${quote(override)}`).join('');
      const innerCommand = `export CODEX_HOME="$HOME/.codex"${environmentExports}; ` +
        `${buildRemotePidRecordCommand(pidFile)}; exec codex app-server${configArgs}`;
      return {
        auth,
        pidFile,
        bridgeMode,
        request: {
          context,
          providerCommand,
          guestCommand: {
            executable: this.runtimePath(),
            args: ['exec', '--', 'sh', '-c', innerCommand],
            env: { ...process.env, TERM: 'dumb' },
          },
          stdio: ['pipe', 'pipe', 'pipe'] as childProcess.StdioOptions,
        },
      };
    } catch (error) {
      auth?.dispose();
      throw error;
    }
  }
}
