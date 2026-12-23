// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { integrations } from '../../integrations/catalog';
import { antigravityModelCatalog } from '../../languagemodels/AntigravityModelCatalog';
import { modelDiscoveryService } from '../../languagemodels/ModelDiscoveryService';
import { SingleFlightTtlCache } from '../../languagemodels/SingleFlightTtlCache';
import { antigravityGuestCommand } from '../../languagemodels/antigravityCliConfig';
import { getIntegrationService } from '../../services/IntegrationService';
import { ProviderStatusMemory } from '../../services/ProviderStatusMemory';
import { runCommand } from '../util/CommandRunner';

const EXCLUDED_PROVIDER_IDS = new Set(['activepieces', 'composio', 'mcp', 'enterprise-gateway']);

export const CLI_PROVIDERS: Record<string, { command: string; versionCommand: string }> = {
  'claude-code': { command: 'claude', versionCommand: 'CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 claude --version' },
  codex:         { command: 'codex', versionCommand: 'codex --version' },
  opencode:      { command: 'opencode', versionCommand: 'opencode --version' },
  cursor:        { command: 'cursor-agent', versionCommand: 'cursor-agent --version' },
  antigravity:   { command: 'agy', versionCommand: 'agy --version' },
};

const CLI_PATH = 'export PATH="$HOME/.local/bin:/mnt/data/npm-global/bin:$PATH";';

const EXTRA_SUPPORTED_PROVIDER_IDS = new Set([...Object.keys(CLI_PROVIDERS), 'custom']);

export interface ProviderRuntimeStatus {
  providerId:       string;
  name:             string;
  description:      string;
  connected:        boolean;
  connectionState:  'on' | 'off';
  activeAccountId?: string;
  accounts: {
    accountId:    string;
    label:        string;
    active:       boolean;
    connected:    boolean;
    connectedAt?: string;
  }[];
  commandLine: {
    required:       boolean;
    command?:       string;
    installed:      boolean;
    authenticated?: boolean;
    /** True when the CLI probe timed out or the guest VM was temporarily unreachable (not a confirmed sign-out). */
    unavailable?:   boolean;
    version?:       string;
    error?:         string;
  };
  sullaCompatible: boolean;
  ready:           boolean;
}

const TRANSIENT_PROBE_ERROR_RE = /\[timeout\]|timed out|limactl|guest.*unavailable|connection refused|ECONNRESET|socket hang up|cannot connect to the docker daemon/i;

export function isTransientCliProbeFailure(res: { exitCode: number; stdout?: string; stderr?: string }): boolean {
  if (res.exitCode === -1) return true;
  if (res.exitCode === 0) return false;
  return TRANSIENT_PROBE_ERROR_RE.test(`${ res.stdout ?? '' }\n${ res.stderr ?? '' }`);
}

class AntigravityStatusCache {
  private cache = new SingleFlightTtlCache<ProviderRuntimeStatus['commandLine']>(30_000);

  clear(): void {
    // A probe that began before logout must not repopulate the new profile's cache.
    this.cache = new SingleFlightTtlCache(30_000);
  }

  async get(): Promise<ProviderRuntimeStatus['commandLine']> {
    const cache = this.cache;
    return cache.fresh() ?? cache.join(async() => {
      const base = { required: true, command: 'agy' };
      const options = { runInGuest: true, target: 'vm' as const, timeoutMs: 10_000, maxOutputChars: 8_000 };
      try {
        const version = await runCommand(antigravityGuestCommand('--version'), [], options);
        if (isTransientCliProbeFailure(version)) {
          return { ...base, installed: false, unavailable: true, error: 'Google Antigravity CLI probe timed out or the VM is temporarily busy.' };
        }
        if (version.exitCode !== 0) {
          return { ...base, installed: false, error: 'Choose Connect Google Antigravity to install the CLI.' };
        }
        const installed = { ...base, installed: true, version: (version.stdout || version.stderr).trim() };
        const help = await runCommand(antigravityGuestCommand('--help'), [], options);
        if (isTransientCliProbeFailure(help)) {
          return { ...installed, authenticated: false, unavailable: true, error: 'Google Antigravity CLI probe timed out or the VM is temporarily busy.' };
        }
        const flags = `${ help.stdout }\n${ help.stderr }`;
        if (!flags.includes('--input-format') || !flags.includes('--output-format')) {
          return { ...installed, authenticated: false, error: 'Choose Connect Google Antigravity to update the CLI.' };
        }
        const models = await runCommand(antigravityGuestCommand('models'), [], { ...options, maxOutputChars: 32_000 });
        if (isTransientCliProbeFailure(models)) {
          return { ...installed, authenticated: false, unavailable: true, error: 'Google Antigravity account check timed out or the VM is temporarily busy.' };
        }
        const authenticated = models.exitCode === 0 && !!models.stdout.trim();
        if (authenticated && this.cache === cache) antigravityModelCatalog.seedFromOutput(models.stdout);
        const status = authenticated
          ? { ...installed, authenticated }
          : {
            ...installed, authenticated, error: 'Choose Connect Google Antigravity to sign in with Google.',
          };
        if (authenticated) cache.store(status);
        return status;
      } catch (err) {
        return {
          ...base,
          installed:   false,
          unavailable: true,
          error:       err instanceof Error ? err.message : 'Google Antigravity CLI probe failed transiently.',
        };
      }
    });
  }
}

const antigravityStatusCache = new AntigravityStatusCache();

export function getAiProviderIntegrations() {
  return Object.values(integrations)
    .filter(integration => integration.category === 'AI Infrastructure')
    .filter(integration => !EXCLUDED_PROVIDER_IDS.has(integration.id))
    .sort((a, b) => (a.sort ?? 999) - (b.sort ?? 999) || a.name.localeCompare(b.name));
}

export function isSullaCompatibleProvider(providerId: string): boolean {
  return modelDiscoveryService.getSupportedProviders().includes(providerId) ||
    EXTRA_SUPPORTED_PROVIDER_IDS.has(providerId);
}

async function loadCliStatus(providerId: string): Promise<ProviderRuntimeStatus['commandLine']> {
  if (providerId === 'antigravity') return getAntigravityStatus();
  const cli = CLI_PROVIDERS[providerId];
  if (!cli) return { required: false, installed: true };

  const res = await runCommand(
    `${ CLI_PATH } command -v ${ cli.command } >/dev/null 2>&1 && ${ cli.versionCommand }`,
    [],
    { runInGuest: true, target: 'vm', timeoutMs: 10_000, maxOutputChars: 4_000 },
  );

  if (res.exitCode === 0) {
    return {
      required:  true,
      command:   cli.command,
      installed: true,
      version:   (res.stdout || res.stderr).trim(),
    };
  }

  return {
    required:  true,
    command:   cli.command,
    installed: false,
    ...(isTransientCliProbeFailure(res) ? { unavailable: true } : {}),
    error:     (res.stderr || res.stdout || `exit ${ res.exitCode }`).trim(),
  };
}

const providerStatusMemory = new ProviderStatusMemory<ProviderRuntimeStatus['commandLine']>(
  loadCliStatus,
  status => status.unavailable !== true,
  (_providerId, _error) => ({ required: true, installed: false, unavailable: true, error: 'Provider CLI status check failed transiently.' }),
);

export function getCliStatus(providerId: string): Promise<ProviderRuntimeStatus['commandLine']> {
  return providerStatusMemory.get(providerId);
}

/** Drop one provider's cached and remembered CLI state after its credentials change. */
export function clearProviderCliStatus(providerId: string): void {
  providerStatusMemory.clear(providerId);
}

/** Re-probe one provider's CLI on the next read while keeping its last definite status. */
export function refreshProviderCliStatus(providerId: string): void {
  providerStatusMemory.expire(providerId);
}

/** Refresh Antigravity's status and models without discarding its last definite status. */
export function refreshAntigravityStatus(): void {
  antigravityStatusCache.clear();
  refreshProviderCliStatus('antigravity');
  antigravityModelCatalog.clear();
}

export function clearAntigravityStatus(): void {
  antigravityStatusCache.clear();
  clearProviderCliStatus('antigravity');
  antigravityModelCatalog.clear();
}

async function getAntigravityStatus(): Promise<ProviderRuntimeStatus['commandLine']> {
  return antigravityStatusCache.get();
}

export async function getProviderRuntimeStatus(providerId: string): Promise<ProviderRuntimeStatus | null> {
  const integration = integrations[providerId];
  if (integration?.category !== 'AI Infrastructure' || EXCLUDED_PROVIDER_IDS.has(providerId)) {
    return null;
  }

  const service = getIntegrationService();
  await service.initialize();

  const [vaultConnected, accounts, activeAccountId, commandLine] = await Promise.all([
    service.isAnyAccountConnected(providerId).catch(() => false),
    service.getAccounts(providerId).catch(() => []),
    service.getActiveAccountId(providerId).catch(() => undefined),
    getCliStatus(providerId),
  ]);

  const connected = providerId === 'antigravity'
    ? commandLine.authenticated === true
    : vaultConnected || ((providerId === 'opencode' || providerId === 'cursor') && commandLine.installed);

  const sullaCompatible = isSullaCompatibleProvider(providerId);
  const ready = connected && sullaCompatible && (!commandLine.required || commandLine.installed);

  return {
    providerId,
    name:            integration.name,
    description:     integration.description,
    connected,
    connectionState: connected ? 'on' : 'off',
    activeAccountId,
    accounts:        accounts.map(account => ({
      accountId:    account.account_id,
      label:        account.label,
      active:       account.active,
      connected:    account.connected,
      connectedAt:  account.connected_at?.toISOString(),
    })),
    commandLine,
    sullaCompatible,
    ready,
  };
}
