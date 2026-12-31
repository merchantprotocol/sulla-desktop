// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import https from 'node:https';

import type { TailscalePreflightIssue, TailscaleStatusSnapshot } from '@pkg/shared/remoteAccess';
import {
  TailscaleCliResolver,
  type ResolvedTailscaleCli,
  type TailscaleCli,
  type TailscaleCliProvider,
  type TailscaleCliProviderStatus,
} from './TailscaleCliResolver';

export type { TailscaleCli, TailscaleCliProvider, TailscaleCliProviderStatus } from './TailscaleCliResolver';

export type ExecCommandResult = { stdout: string; stderr: string };
export type ExecCommandFn = (binary: string, args: string[], timeoutMs: number) => Promise<ExecCommandResult>;
export type PathExistsFn = (candidate: string) => Promise<boolean>;

export interface TailscaleStatusJsonResult {
  installed: boolean;
  status: Record<string, any> | null;
  error?: string;
}
export type ProbeUrlFn = (url: string, timeoutMs: number, options?: { agent: import('http').Agent; servername: string }) => Promise<{ ok: boolean; status?: number; error?: string }>;

const DEFAULT_SULLA_NETWORK_DNS_DOMAIN = 'n.sulladesktop.com';

function defaultExec(binary: string, args: string[], timeoutMs: number): Promise<ExecCommandResult> {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const message = (stderr || err.message || 'Sulla network command failed').trim();
        reject(new Error(message));
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

async function defaultPathExists(candidate: string): Promise<boolean> {
  if (!candidate.includes('/') && !candidate.includes('\\')) return true;
  try {
    await fs.access(candidate);
    return true;
  } catch {
    return false;
  }
}

function defaultProbeUrl(url: string, timeoutMs: number, options?: { agent: import('http').Agent; servername: string }): Promise<{ ok: boolean; status?: number; error?: string }> {
  return new Promise((resolve) => {
    const req = https.get(url, { timeout: timeoutMs, ...options }, (res) => {
      let body = '';
      res.on('data', chunk => { body += String(chunk); });
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        if (status >= 200 && status < 300 && body.includes('"ok"')) {
          resolve({ ok: true, status });
        } else {
          resolve({ ok: false, status, error: `Unexpected HTTP ${ status } from Sulla network HTTPS route` });
        }
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('Timed out reaching Sulla network HTTPS endpoint'));
    });
    req.on('error', err => resolve({ ok: false, error: err.message }));
  });
}

export interface TailscaleServeServiceDeps {
  exec?:       ExecCommandFn;
  pathExists?: PathExistsFn;
  probeUrl?:   ProbeUrlFn;
  cliProvider?: TailscaleCliProvider;
  networkDnsDomain?: string;
  platform?:   NodeJS.Platform;
  now?:        () => Date;
}

/**
 * Inspects Sulla network connection state, manages Sulla's
 * dedicated `tailscale serve` HTTPS route, and verifies live end-to-end reachability.
 */
export class TailscaleServeService {
  private readonly exec: ExecCommandFn;
  private readonly pathExists: PathExistsFn;
  private readonly probeUrl: ProbeUrlFn;
  private readonly cliResolver: TailscaleCliResolver;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => Date;
  private readonly networkDnsDomain: string;

  constructor(deps: TailscaleServeServiceDeps = {}) {
    this.exec = deps.exec ?? defaultExec;
    this.pathExists = deps.pathExists ?? defaultPathExists;
    this.probeUrl = deps.probeUrl ?? defaultProbeUrl;
    this.platform = deps.platform ?? process.platform;
    this.now = deps.now ?? (() => new Date());
    this.networkDnsDomain = this.normalizeNetworkDnsDomain(
      deps.networkDnsDomain ?? process.env.SULLA_NET_DNS_DOMAIN ?? DEFAULT_SULLA_NETWORK_DNS_DOMAIN,
    );
    this.cliResolver = new TailscaleCliResolver({
      provider: deps.cliProvider,
      exec: this.exec,
      pathExists: this.pathExists,
      platform: this.platform,
    });
  }

  async findBinary(): Promise<string | null> {
    return (await this.cliResolver.resolve()).cli?.binary ?? null;
  }

  /** Reads the currently selected tailnet node status without bypassing its CLI provider. */
  async readStatusJson(): Promise<TailscaleStatusJsonResult> {
    const cli = (await this.cliResolver.resolve()).cli;
    if (!cli) return { installed: false, status: null };
    try {
      const { stdout } = await this.execCli(cli, ['status', '--json'], 6_000);
      const parsed: unknown = JSON.parse(stdout);
      return parsed && typeof parsed === 'object'
        ? { installed: true, status: parsed as Record<string, any> }
        : { installed: true, status: null, error: 'Tailscale returned an invalid status document.' };
    } catch (error) {
      return { installed: true, status: null, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private execCli(cli: TailscaleCli, args: string[], timeoutMs: number): Promise<ExecCommandResult> {
    return this.exec(cli.binary, [...cli.baseArgs, ...args], timeoutMs);
  }

  async inspect(httpsPort: number, localPort: number, probeReachability = true): Promise<TailscaleStatusSnapshot> {
    const checkedAt = this.now().toISOString();
    const resolution = await this.cliResolver.resolve();
    const cli = resolution.cli;
    const builtInStatus = resolution.providerStatus;
    const binaryPath = cli?.binary ?? null;
    const base: TailscaleStatusSnapshot = {
      installed:          !!binaryPath || !!builtInStatus,
      binaryPath,
      source:             cli?.source ?? null,
      backendState:       binaryPath ? 'Unknown' : 'NotInstalled',
      connected:          false,
      dnsName:            null,
      tailnetName:        null,
      tailscaleIp:        null,
      tailscaleUserLogin: null,
      authUrl:            null,
      httpsCertsEnabled:  false,
      serveActive:        false,
      servePort:          httpsPort,
      serveTarget:        null,
      serveConflict:      null,
      serveUrl:           null,
      reachabilityOk:     false,
      reachabilityError:  null,
      reachabilityStatus: 'unknown',
      checkedAt,
      issues:             [],
    };

    if (!cli) {
      this.addUnavailableCliIssue(base, builtInStatus);
      return base;
    }

    let rawStatus: any;
    try {
      const { stdout } = await this.execCli(cli, ['status', '--json'], 6_000);
      rawStatus = JSON.parse(stdout);
    } catch {
      base.backendState = 'Stopped';
      base.issues.push({
        code:   'daemon_stopped',
        severity: 'error',
        title:  'Sulla network is not running',
        detail: 'Turn on Sulla network in Settings, then click Re-check.',
      });
      return base;
    }

    const backendState = String(rawStatus?.BackendState ?? 'Unknown');
    base.backendState = backendState;
    // Sign-in is handled by Sulla Settings. Never expose backend auth URLs here.
    base.authUrl = null;

    const self = rawStatus?.Self ?? {};
    const dnsName = typeof self.DNSName === 'string' ? self.DNSName.trim().toLowerCase().replace(/\.$/, '') : '';
    base.dnsName = this.isSullaNetworkDnsName(dnsName) ? dnsName : null;
    base.tailnetName = typeof rawStatus?.CurrentTailnet?.Name === 'string' ? rawStatus.CurrentTailnet.Name : null;
    base.tailscaleIp = Array.isArray(self.TailscaleIPs) && typeof self.TailscaleIPs[0] === 'string' ? self.TailscaleIPs[0] : null;
    base.tailscaleUserLogin = this.extractUserLogin(rawStatus, self);
    base.httpsCertsEnabled = Array.isArray(rawStatus?.CertDomains) && rawStatus.CertDomains.length > 0;
    base.connected = backendState === 'Running';

    if (backendState === 'NeedsLogin') {
      base.issues.push({
        code:        'needs_login',
        severity:    'error',
        title:       'Sign in to Sulla network',
        detail:      'Sulla network is not signed in on this Mac. Sign in from Settings, then click Re-check.',
        actionLabel: 'Open Settings',
      });
      return base;
    }

    if (!base.connected) {
      base.issues.push({
        code:     'daemon_stopped',
        severity: 'error',
        title:    `Sulla network is ${ backendState }`,
        detail:   'Turn on Sulla network in Settings, then click Re-check.',
      });
      return base;
    }

    if (!base.dnsName) {
      base.issues.push({
        code:        'missing_dns_name',
        severity:    'error',
        title:       'Sulla network device name is not ready',
        detail:      `Waiting for a Sulla network device name under ${ this.networkDnsDomain }. Check again after the device is approved.`,
        actionLabel: 'Re-check',
      });
    }

    if (!base.httpsCertsEnabled) {
      base.issues.push({
        code:        'https_certs_disabled',
        severity:    'error',
        title:       'Sulla network HTTPS certificate is pending or unavailable',
      detail:      'The device certificate is not available yet. DNS validation may still be running, or the Sulla network service may still need its DNS provider token configured. Wait and re-check; Remote Access stays off until the certificate is ready.',
        actionLabel: 'Re-check',
      });
    }

    const expectedTarget = `http://127.0.0.1:${ localPort }`;
    const serveInfo = await this.readServeRoute(cli, base.dnsName, httpsPort);
    base.serveTarget = serveInfo.target;
    if (serveInfo.target) {
      if (this.normalizeTarget(serveInfo.target) === expectedTarget) {
        base.serveActive = true;
      } else {
        base.serveConflict = serveInfo.target;
        base.issues.push({
          code:     'serve_port_conflict',
          severity: 'error',
          title:    `Sulla network HTTPS port ${ httpsPort } is already in use`,
          detail:   `Port ${ httpsPort } currently proxies to ${ serveInfo.target }. Pick a different HTTPS port in Settings.`,
        });
      }
    }

    if (base.dnsName) {
      base.serveUrl = httpsPort === 443 ? `https://${ base.dnsName }` : `https://${ base.dnsName }:${ httpsPort }`;
    }

    if (probeReachability && base.serveActive && base.serveUrl) {
      const probeUrl = `${ base.serveUrl }/api/remote/v1/health`;
      let probe: { ok: boolean; status?: number; error?: string };
      if (cli.source === 'built-in') {
        let agent: import('http').Agent | null;
        try {
          agent = await this.cliResolver.agentFor(probeUrl);
        } catch {
          return base;
        }
        if (!agent) return base;
        const servername = base.dnsName;
        if (!servername) return base;
        probe = await this.probeUrl(probeUrl, 6_000, { agent, servername });
      } else {
        probe = await this.probeUrl(probeUrl, 6_000);
      }
      base.reachabilityOk = probe.ok;
      base.reachabilityError = probe.ok ? null : (probe.error ?? 'Health check failed');
      base.reachabilityStatus = probe.ok ? 'ok' : 'failed';
      if (!probe.ok) {
        base.issues.push({
          code:     'reachability_failed',
          severity: 'warning',
          title:    'Sulla network HTTPS route is configured, but the health check failed',
          detail:   base.reachabilityError ?? 'Could not reach Sulla through the Sulla network HTTPS route.',
        });
      }
    }

    return base;
  }

  async enableServe(httpsPort: number, localPort: number): Promise<TailscaleStatusSnapshot> {
    const pre = await this.inspect(httpsPort, localPort, false);
    if (!pre.installed || !pre.binaryPath || !pre.connected || !pre.dnsName || !pre.httpsCertsEnabled || pre.serveConflict) {
      return pre;
    }

    const target = `http://127.0.0.1:${ localPort }`;
    try {
      await this.execResolvedCli(pre, ['serve', '--bg', `--https=${ httpsPort }`, target], 15_000);
    } catch {
      const after = await this.inspect(httpsPort, localPort, false);
      const alreadyHas = after.issues.some(i => i.code === 'serve_enable_failed');
      if (!alreadyHas) {
        after.issues.push({
          code:        'serve_enable_failed',
          severity:    'error',
          title:       'Failed to configure Sulla network HTTPS routing',
          detail:      'Sulla network could not configure the HTTPS route. Re-check network status and try again.',
          actionLabel: 'Re-check',
        });
      }
      return after;
    }

    return this.inspect(httpsPort, localPort, true);
  }

  async disableServe(httpsPort: number, localPort: number): Promise<TailscaleStatusSnapshot> {
    const cli = (await this.cliResolver.resolve()).cli;
    if (cli) {
      try {
        await this.execCli(cli, ['serve', `--https=${ httpsPort }`, 'off'], 10_000);
      } catch {
        // Best effort: route may already be absent.
      }
    }
    return this.inspect(httpsPort, localPort, false);
  }

  private extractUserLogin(rawStatus: any, self: any): string | null {
    const userId = self?.UserID;
    const users = rawStatus?.User;
    if (userId !== undefined && users && typeof users === 'object') {
      const profile = users[String(userId)];
      if (typeof profile?.LoginName === 'string' && profile.LoginName) return profile.LoginName;
    }
    return null;
  }

  private async readServeRoute(cli: ResolvedTailscaleCli, dnsName: string | null, httpsPort: number): Promise<{ target: string | null }> {
    try {
      const { stdout } = await this.execCli(cli, ['serve', 'status', '--json'], 6_000);
      if (!stdout.trim()) return { target: null };
      const parsed = JSON.parse(stdout);
      const web = parsed?.Web;
      if (!web || typeof web !== 'object') return { target: null };

      const suffix = `:${ httpsPort }`;
      for (const [hostPortKey, config] of Object.entries(web)) {
        const matchesHost = !dnsName || hostPortKey === `${ dnsName }${ suffix }` || hostPortKey.endsWith(suffix);
        if (!matchesHost) continue;
        const root = (config as any)?.Handlers?.['/'];
        if (typeof root?.Proxy === 'string' && root.Proxy) {
          return { target: root.Proxy };
        }
      }
      return { target: null };
    } catch {
      return { target: null };
    }
  }

  private normalizeTarget(target: string): string {
    return target.trim().replace(/\/+$/, '').replace('://localhost:', '://127.0.0.1:');
  }

  private addUnavailableCliIssue(base: TailscaleStatusSnapshot, status: TailscaleCliProviderStatus | null): void {
    let issue: TailscalePreflightIssue;
    if (status?.mode === 'system') {
      issue = {
        code: 'not_installed', severity: 'error', title: 'Sulla network client is unavailable',
        detail: 'The selected Sulla network client is unavailable. Turn on Sulla network in Settings, then click Re-check.',
        actionLabel: 'Open Settings',
      };
    } else if (!status) {
      issue = {
        code: 'not_installed', severity: 'error', title: 'Sulla network is unavailable',
        detail: 'Turn on Sulla network in Settings, then click Re-check.',
        actionLabel: 'Open Settings',
      };
    } else if (!status.enabled || status.mode === 'off') {
      issue = { code: 'not_enabled', severity: 'error', title: 'Sulla network is off', detail: 'Turn on Sulla network in Settings.', actionLabel: 'Open Settings' };
    } else if (!status.loggedIn || status.backendState === 'NeedsLogin') {
      issue = { code: 'needs_login', severity: 'error', title: 'Sign in to Sulla network', detail: 'Sign in to Sulla network in Settings.', actionLabel: 'Open Settings' };
    } else {
      issue = { code: 'daemon_stopped', severity: 'error', title: 'Sulla network is not running', detail: 'Turn on Sulla network in Settings, then click Re-check.' };
    }
    if (status) base.backendState = status.backendState;
    base.issues.push(issue);
  }

  private async execResolvedCli(snapshot: TailscaleStatusSnapshot, args: string[], timeoutMs: number): Promise<ExecCommandResult> {
    const cli = (await this.cliResolver.resolve()).cli;
    if (!cli || cli.binary !== snapshot.binaryPath || cli.source !== snapshot.source) {
      throw new Error('Sulla network client changed before HTTPS routing could be configured');
    }
    return this.execCli(cli, args, timeoutMs);
  }

  private normalizeNetworkDnsDomain(domain: string): string {
    return domain.trim().toLowerCase().replace(/^\.+|\.+$/g, '') || DEFAULT_SULLA_NETWORK_DNS_DOMAIN;
  }

  private isSullaNetworkDnsName(hostname: string): boolean {
    const suffix = `.${ this.networkDnsDomain }`;
    if (!hostname.endsWith(suffix)) return false;
    const labels = hostname.slice(0, -suffix.length).split('.');
    return labels.length === 2 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  }
}
