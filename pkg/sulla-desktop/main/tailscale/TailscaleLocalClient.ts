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
    const { stdout } = await this.run(['status', '--json'], timeoutMs);
    try {
      return JSON.parse(stdout) as TailscaleStatusResponse;
    } catch (error) {
      throw new Error('Tailscale returned invalid status JSON', { cause: error });
    }
  }

  /** Reads the active backend preferences (used to verify ControlURL on upgrades). */
  async prefs(timeoutMs = 5_000): Promise<{ ControlURL?: string }> {
    try {
      const { stdout } = await this.run(['debug', 'prefs'], timeoutMs);
      const parsed = JSON.parse(stdout) as { ControlURL?: unknown };
      return typeof parsed?.ControlURL === 'string' ? { ControlURL: parsed.ControlURL } : {};
    } catch {
      return {};
    }
  }

  /** Requests login for this Mac and captures the browser URL from output or status. */
  async up(hostName: string, controlURL?: string, options: { forceReauth?: boolean } = {}): Promise<{ authUrl: string | null; output: string }> {
    let output = '';
    let failure: unknown;
    try {
      const args = ['up', `--hostname=${ hostName }`];
      if (controlURL) args.push(`--login-server=${ controlURL }`);
      if (options.forceReauth) args.push('--force-reauth');
      const result = await this.run(args, 10_000);
      output = `${ result.stdout }\n${ result.stderr }`;
    } catch (error) {
      failure = error;
      output = this.errorOutput(error);
    }
    try {
      await this.status();
      return { authUrl: null, output };
    } catch (statusError) {
      if (failure) throw new Error('Could not start Tailscale login or read login status', { cause: statusError });
      throw statusError;
    }
    throw new Error('Could not start Tailscale login', { cause: failure });
  }

  /** Removes the current machine from its selected tailnet. */
  async logout(): Promise<void> {
    await this.run(['logout'], 10_000);
  }

  /** Configures a TCP Serve target on this selected Sulla network node. */
  async configureTcpForward(port: number, targetPort: number | null): Promise<void> {
    const target = targetPort === null ? 'off' : `tcp://127.0.0.1:${ targetPort }`;
    await this.run(['serve', '--bg', `--tcp=${ port }`, target], 10_000);
  }

  private run(args: string[], timeoutMs: number): Promise<CommandResult> {
    return this.executor.run(this.invocation.binary, [...this.invocation.baseArgs, ...args], timeoutMs);
  }

  private errorOutput(error: unknown): string {
    if (!(error instanceof Error)) return String(error);
    const output = error as Error & { stdout?: string; stderr?: string };
    return `${ output.stdout ?? '' }\n${ output.stderr ?? '' }\n${ error.message }`;
  }

}
