// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface OAuthAccountSummary {
  account_id: string;
  label?:     string;
  connected?: boolean;
}

export interface OAuthAccountTargetParams {
  integrationId:      string;
  integrationName?:   string;
  explicitAccountId?: string;
  accountLabel?:      string;
  existingAccounts:   readonly OAuthAccountSummary[];
}

export interface OAuthAccountTarget {
  accountId: string;
  label:     string;
}

/**
 * Resolves the target OAuth `accountId` and display `label` without clobbering
 * existing connected accounts or overwriting lone disconnected account labels.
 */
export class OAuthAccountTargetResolver {
  private static readonly ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
  private static readonly MULTI_ORG_OAUTH_INTEGRATION_IDS = new Set(['birch']);

  private readonly multiOrgIntegrationIds: ReadonlySet<string>;

  constructor(multiOrgIntegrationIds?: Iterable<string>) {
    this.multiOrgIntegrationIds = multiOrgIntegrationIds
      ? new Set(Array.from(multiOrgIntegrationIds, id => id.trim().toLowerCase()).filter(Boolean))
      : OAuthAccountTargetResolver.MULTI_ORG_OAUTH_INTEGRATION_IDS;
  }

  resolve(params: OAuthAccountTargetParams): OAuthAccountTarget {
    const integrationId = params.integrationId.trim();
    const integrationName = (params.integrationName || integrationId || 'OAuth').trim();
    const trimmedExplicitId = typeof params.explicitAccountId === 'string'
      ? params.explicitAccountId.trim()
      : '';
    const trimmedLabel = typeof params.accountLabel === 'string'
      ? params.accountLabel.trim().slice(0, 120)
      : '';
    const existingById = new Map<string, OAuthAccountSummary>(
      params.existingAccounts.map(account => [account.account_id.toLowerCase(), account]),
    );

    if (trimmedExplicitId) {
      const existingMatch = existingById.get(trimmedExplicitId.toLowerCase());
      const existingLabel = existingMatch?.label?.trim();
      const label = trimmedLabel
        || (existingMatch ? (existingLabel || trimmedExplicitId) : `${ integrationName } OAuth`);
      return {
        accountId: trimmedExplicitId,
        label,
      };
    }

    const safePrefix = this.slugify(integrationId, 118) || 'oauth';

    if (trimmedLabel) {
      const slug = this.slugify(trimmedLabel, 120);
      const candidateId = slug && OAuthAccountTargetResolver.ACCOUNT_ID_PATTERN.test(slug)
        ? slug
        : safePrefix;
      const existingMatch = existingById.get(candidateId.toLowerCase());
      return {
        accountId: existingMatch && existingMatch.connected === false
          ? existingMatch.account_id
          : this.deduplicate(candidateId, safePrefix, existingById),
        label: trimmedLabel,
      };
    }

    const oauthAccount = existingById.get('oauth');
    if (this.isMultiOrgIntegration(integrationId)) {
      const connectedAccounts = params.existingAccounts.filter(account => account.connected === true);
      const disconnectedAccounts = params.existingAccounts.filter(account => account.connected === false);
      if (
        !oauthAccount
        && connectedAccounts.length === 0
        && disconnectedAccounts.length === 1
        && params.existingAccounts.length === 1
      ) {
        const loneDisconnected = disconnectedAccounts[0];
        return {
          accountId: loneDisconnected.account_id,
          label:     loneDisconnected.label?.trim() || loneDisconnected.account_id,
        };
      }

      if (!oauthAccount || oauthAccount.connected === false) {
        return {
          accountId: 'oauth',
          label:     oauthAccount?.label?.trim() || `${ integrationName } OAuth`,
        };
      }

      const suffix = this.nextAvailableSuffix(safePrefix, existingById);
      return {
        accountId: `${ safePrefix }-${ suffix }`,
        label:     `${ integrationName } ${ suffix }`,
      };
    }

    return {
      accountId: 'oauth',
      label:     oauthAccount?.label?.trim() || `${ integrationName } OAuth`,
    };
  }

  private isMultiOrgIntegration(integrationId: string): boolean {
    return this.multiOrgIntegrationIds.has(integrationId.toLowerCase());
  }

  private slugify(raw: string, maxLength: number): string {
    return raw
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^[^a-z0-9]+/, '')
      .replace(/-+$/, '')
      .slice(0, maxLength)
      .replace(/-+$/, '');
  }

  private deduplicate(
    base: string,
    safePrefix: string,
    existingById: ReadonlyMap<string, OAuthAccountSummary>,
  ): string {
    const normalizedBase = OAuthAccountTargetResolver.ACCOUNT_ID_PATTERN.test(base)
      ? base.slice(0, 128)
      : safePrefix;
    if (!existingById.has(normalizedBase.toLowerCase())) return normalizedBase;
    const stem = normalizedBase.slice(0, 118).replace(/-+$/, '') || safePrefix;
    const suffix = this.nextAvailableSuffix(stem, existingById);
    return `${ stem }-${ suffix }`;
  }

  private nextAvailableSuffix(
    stem: string,
    existingById: ReadonlyMap<string, OAuthAccountSummary>,
  ): number {
    let suffix = 2;
    while (existingById.has(`${ stem }-${ suffix }`.toLowerCase())) {
      suffix += 1;
    }
    return suffix;
  }
}
