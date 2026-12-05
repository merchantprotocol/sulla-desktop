// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import { MAX_CREDENTIAL_BYTES } from './LocalAuthorityLimits.js';
import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

interface LoginFields {
  username?: string;
  password?: string;
}

/** Resolves one saved login, never combining fields from two representations. */
export class HumanWebsiteLoginResolver {
  constructor(private readonly metadata: WebsiteLoginMetadata = new WebsiteLoginMetadata()) {}

  resolve(integrationRef: string | null, item: VaultItemPlaintext, agentId: string) {
    const top = { username: item.username, password: item.password };
    const savedOrigins = this.metadata.originsFromItemUris(item.uris);
    if (integrationRef === null) {
      return item.type === 'login' && savedOrigins.length ? { ...top, origins: savedOrigins } : null;
    }

    const integration = item.integration;
    if (integration?.integrationId !== 'website' || !/^[A-Za-z0-9._-]{1,128}$/.test(integration.accountId) ||
        integrationRef !== `website/${ integration.accountId }` ||
        !this.metadata.allowsLinkedHumanAutofill(integration.properties, agentId)) return null;

    const embedded = { username: integration.properties?.username, password: integration.properties?.password };
    if (this.conflict(top.username, embedded.username) || this.conflict(top.password, embedded.password)) return null;
    const linkedOrigin = this.metadata.originFrom(integration.properties?.website_url);
    const hasSavedUris = item.uris !== undefined && (!Array.isArray(item.uris) || item.uris.length > 0);
    if (hasSavedUris) {
      if (this.hasPair(top)) return savedOrigins.length ? { ...top, origins: savedOrigins } : null;
      if (!this.hasPair(embedded)) return savedOrigins.length ? { ...top, origins: savedOrigins } : null;
      // An embedded-only pair is bound to its own URL, and saved URI restrictions still apply.
      const origins = savedOrigins.filter(origin => origin === linkedOrigin);
      return origins.length ? { ...embedded, origins } : null;
    }
    // Legacy integration-only items have no saved URIs and use their verified linked properties.
    return linkedOrigin ? { ...embedded, origins: [linkedOrigin] } : null;
  }

  isComplete(fields: LoginFields): boolean {
    return this.hasPair(fields) &&
      Buffer.byteLength(fields.username) + Buffer.byteLength(fields.password) <= MAX_CREDENTIAL_BYTES;
  }

  private hasPair(fields: LoginFields): fields is { username: string; password: string } {
    return typeof fields.username === 'string' && !!fields.username &&
      typeof fields.password === 'string' && !!fields.password;
  }

  private conflict(top: unknown, embedded: unknown): boolean {
    return [top, embedded].some(value => value !== undefined && typeof value !== 'string') ||
      (top !== undefined && embedded !== undefined && top !== embedded);
  }
}
