// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { NodeCommandExecutor } from './TailscaleProcess';

import type { CommandExecutor, CommandResult } from './TailscaleProcess';

/** Tailscale status JSON fields consumed by Sulla; unknown upstream fields are ignored. */
export interface TailscaleStatusResponse {
  BackendState?: unknown;
  AuthURL?: unknown;
  Self?: TailscaleNodeResponse;
  Peer?: Record<string, TailscaleNodeResponse>;
  Users?: Record<string, { LoginName?: unknown }>;
  CurrentTailnet?: { Name?: unknown };
  CertDomains?: unknown;
  Version?: unknown;
}

export interface TailscaleNodeResponse {
  ID?: unknown;
  UserID?: unknown;
  HostName?: unknown;
  DNSName?: unknown;
  TailscaleIPs?: unknown;
  Tags?: unknown;
  OS?: unknown;
  Online?: unknown;
  LastSeen?: unknown;
}

/** Matching tailscale CLI invocation for system or private built-in state. */
export interface TailscaleCliInvocation {
  binary: string;
  baseArgs: string[];
}

/** CLI wrapper that always adds the selected daemon socket before the command. */
export class TailscaleLocalClient {
  constructor(
    private readonly invocation: TailscaleCliInvocation,
    private readonly executor: CommandExecutor = new NodeCommandExecutor(),
  ) {}

  /** How a sibling service such as TailscaleServeService must invoke this backend's CLI. */
  cli(): TailscaleCliInvocation {
    return { binary: this.invocation.binary, baseArgs: [...this.invocation.baseArgs] };
  }

  /** Reads the backend's machine, peer, login, and HTTPS certificate state. */
  async status(timeoutMs = 8_000): Promise<TailscaleStatusResponse> {
    const { stdout } = await this.runCli(['status', '--json'], timeoutMs);
    try {
      return JSON.parse(stdout) as TailscaleStatusResponse;
    } catch (error) {
      throw new Error('Tailscale returned invalid status JSON', { cause: error });
    }
  }

  /** Requests login for this Mac and captures the browser URL from output or status. */
  async up(hostName: string): Promise<{ authUrl: string | null; output: string }> {
    let output = '';
    let failure: unknown;
    try {
      const result = await this.runCli(['up', `--hostname=${ hostName }`], 10_000);
      output = `${ result.stdout }\n${ result.stderr }`;
    } catch (error) {
      failure = error;
      output = this.errorOutput(error);
    }
    const outputUrl = this.extractAuthUrl(output);
    if (outputUrl) return { authUrl: outputUrl, output };
    try {
      const state = await this.status();
      const authUrl = typeof state.AuthURL === 'string' && state.AuthURL ? state.AuthURL : null;
      if (authUrl || !failure) return { authUrl, output };
    } catch (statusError) {
      if (failure) throw new Error('Could not start Tailscale login or read login status', { cause: statusError });
      throw statusError;
    }
    throw new Error('Could not start Tailscale login', { cause: failure });
  }

  /** Removes the current machine from its selected tailnet. */
  async logout(): Promise<void> {
    await this.runCli(['logout'], 10_000);
  }

  runCli(args: string[], timeoutMs = 10_000): Promise<CommandResult> {
    return this.executor.run(this.invocation.binary, [...this.invocation.baseArgs, ...args], timeoutMs);
  }

  private errorOutput(error: unknown): string {
    if (!(error instanceof Error)) return String(error);
    const output = error as Error & { stdout?: string; stderr?: string };
    return `${ output.stdout ?? '' }\n${ output.stderr ?? '' }\n${ error.message }`;
  }

  private extractAuthUrl(output: string): string | null {
    const match = output.match(/https?:\/\/login\.tailscale\.com\/[a-zA-Z0-9_/?=&%.-]+/);
    return match?.[0] ?? null;
  }
}
