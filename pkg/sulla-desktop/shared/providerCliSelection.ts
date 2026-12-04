// SPDX-License-Identifier: GPL-2.0-or-later

export const PROVIDER_CLI_IDS = ['claude-code', 'codex', 'opencode', 'cursor'] as const;
export type ProviderCliId = typeof PROVIDER_CLI_IDS[number];

/** Only container CLIs with an exact, script-free package install are pinned. */
export const VERSIONED_PROVIDER_CLI_IDS = ['claude-code', 'codex'] as const;
export type VersionedProviderCliId = typeof VERSIONED_PROVIDER_CLI_IDS[number];

export type ProviderCliSelection =
  | { mode: 'image-default' }
  | { mode: 'versioned'; version: string };
export type ProviderCliSnapshot = Record<ProviderCliId, ProviderCliSelection>;

const ROOT = '/mnt/data/sulla/provider-clis';
const VERSION = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;
const IMAGE_PATH = '/mnt/data/npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

export function providerCliPrefix(provider: string, version: string): string {
  if (!(VERSIONED_PROVIDER_CLI_IDS as readonly string[]).includes(provider) || !VERSION.test(version)) {
    throw new Error('Unsupported provider CLI version');
  }
  return `${ ROOT }/${ provider }/${ version }`;
}

export function providerCliSnapshotForSelection(selected: Record<string, unknown>): ProviderCliSnapshot {
  return Object.fromEntries(PROVIDER_CLI_IDS.map(provider => {
    const value = selected[provider];
    if (value === undefined || value === null) return [provider, { mode: 'image-default' }];
    if (!(VERSIONED_PROVIDER_CLI_IDS as readonly string[]).includes(provider) || typeof value !== 'string' || !VERSION.test(value)) {
      throw new Error(`Saved ${ provider } CLI selection is invalid; refusing an image-default fallback.`);
    }
    return [provider, { mode: 'versioned', version: value }];
  })) as ProviderCliSnapshot;
}

export interface ProviderCliPinnedPrefix { provider: VersionedProviderCliId; version: string; prefix: string }

/** Strictly resolve versioned package-store references; invalid evidence never degrades to image defaults. */
export function providerCliPinnedPrefixes(value: unknown): ProviderCliPinnedPrefix[] {
  if (value === undefined) return [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Provider CLI snapshot is invalid');
  const snapshot = value as Record<string, unknown>;
  if (Object.keys(snapshot).some(provider => !(PROVIDER_CLI_IDS as readonly string[]).includes(provider)) ||
      PROVIDER_CLI_IDS.some(provider => !Object.prototype.hasOwnProperty.call(snapshot, provider))) {
    throw new Error('Provider CLI snapshot is incomplete');
  }
  const pinned: ProviderCliPinnedPrefix[] = [];
  for (const provider of PROVIDER_CLI_IDS) {
    const selection = snapshot[provider];
    if (!selection || typeof selection !== 'object' || Array.isArray(selection)) throw new Error('Provider CLI selection is invalid');
    const choice = selection as Record<string, unknown>;
    if (choice.mode === 'image-default') continue;
    if (choice.mode !== 'versioned' || !(VERSIONED_PROVIDER_CLI_IDS as readonly string[]).includes(provider) ||
        typeof choice.version !== 'string') {
      throw new Error('Provider CLI selection is unsupported');
    }
    pinned.push({ provider: provider as VersionedProviderCliId, version: choice.version, prefix: providerCliPrefix(provider, choice.version) });
  }
  return pinned;
}

export function providerCliContainerSettings(snapshot?: ProviderCliSnapshot): { binds: string[]; env: Record<string, string>; pinned: { provider: VersionedProviderCliId; version: string; prefix: string }[] } {
  const pinned = providerCliPinnedPrefixes(snapshot);
  if (!pinned.length) return { binds: [], env: {}, pinned: [] };
  return {
    binds: pinned.map(row => `${ row.prefix }:/opt/sulla-provider-clis/${ row.provider }/${ row.version }:ro`),
    env: { PATH: [...pinned.map(row => `/opt/sulla-provider-clis/${ row.provider }/${ row.version }/node_modules/.bin`), IMAGE_PATH].join(':') },
    pinned,
  };
}
