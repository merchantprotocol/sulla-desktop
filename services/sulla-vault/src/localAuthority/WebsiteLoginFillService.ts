// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerWebsiteLoginFillAction } from '../contracts.js';
import { MAX_CREDENTIAL_BYTES } from './LocalAuthorityLimits.js';
import type { ItemRow } from './LocalAuthorityTypes.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { LocalVaultError } from './LocalVaultError.js';
import { HumanWebsiteLoginPolicy } from './HumanWebsiteLoginPolicy.js';
import { WebsiteLoginFillEnvelopeCipher } from './WebsiteLoginFillEnvelopeCipher.js';
import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

export interface WebsiteLoginFillPreparationInput {
  accountId: string;
  /** Trusted Desktop metadata marker; prevents an item handle from aliasing a custom agent account. */
  humanItem?: boolean;
  publicKey: unknown;
  tabOrigin: string;
  displayNameCandidate?: string;
  /** The main-process caller identity; required for human-item policy rechecks. */
  agentId?: string;
}

/** Opens a website login only long enough to encrypt it for the target renderer. */
export class WebsiteLoginFillService {
  constructor(
    private readonly host: LocalAuthorityHost,
    private readonly envelopeCipher: WebsiteLoginFillEnvelopeCipher = new WebsiteLoginFillEnvelopeCipher(),
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly humanWebsiteLoginPolicy: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
  ) {}

  async prepare(
    callerId: string,
    token: string | undefined,
    input: WebsiteLoginFillPreparationInput,
  ): Promise<BrokerWebsiteLoginFillAction> {
    return this.host.runSecurityOperation(async() => {
      // Only Electron main has the approval identity file; the agent/tools
      // broker identity cannot turn this ciphertext endpoint into secret egress.
      this.host.requireDesktopIdentity(callerId, token);
      const accountId = typeof input?.accountId === 'string' ? input.accountId.trim() : '';
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(accountId)) {
        throw new LocalVaultError('invalid_operation', 400, 'Website login reference is invalid');
      }
      if (input.humanItem !== undefined && typeof input.humanItem !== 'boolean') {
        throw new LocalVaultError('invalid_operation', 400, 'Website login reference is invalid');
      }

      const keys = this.host.requireKeys();
      const generation = this.host.generation;
      const humanItem = input.humanItem === true;
      const humanItemId = humanItem ? this.websiteLoginMetadata.humanItemIdFromAccountId(accountId) : null;
      const linkedRef = `website/${ accountId }`;
      if (humanItem && humanItemId && this.websiteLoginMetadata.accountIdForHumanItem(humanItemId) !== accountId) {
        throw new LocalVaultError('policy_denied', 404, 'Website login is unavailable');
      }
      const result = humanItemId
        ? await this.host.itemRepository.findOwnedHumanWebsiteLogin<ItemRow>([humanItemId, keys.userId])
        : humanItem
          ? await this.host.itemRepository.findOwnedLinkedHumanWebsiteLogin<ItemRow>([keys.userId, linkedRef])
          : await this.host.itemRepository.findOwnedIntegrationCredential<ItemRow>([keys.userId, linkedRef]);
      const row = result.rows[0];
      if (!row || row.owner_user_id !== keys.userId || row.collection_id ||
          (humanItem && (row.created_by_agent === true || (humanItemId
            ? row.item_type !== 'login' || row.id.toLowerCase() !== humanItemId || row.integration_ref !== null
            : row.integration_ref !== linkedRef)))) {
        throw new LocalVaultError('policy_denied', 404, 'Website login is unavailable');
      }
      // The trusted marker selects a lookup, not a policy. An unmarked request
      // for a human-linked website login must still pass the same human policy.
      const humanSavedLogin = humanItem || (row.integration_ref === linkedRef && row.created_by_agent !== true);

      let item: VaultItemPlaintext | undefined;
      let plaintextText = '';
      let username = '';
      let password = '';
      try {
        plaintextText = await this.host.openItemText(
          { version: 1, ciphertext: row.ciphertext, encryptedItemKey: row.encrypted_item_key },
          keys.userKey,
          { itemId: row.id, ownerId: keys.userId },
        );
        item = JSON.parse(plaintextText) as VaultItemPlaintext;
        plaintextText = '';

        if (humanSavedLogin) {
          const agentId = input.agentId?.trim() ?? '';
          if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(agentId)) {
            throw new LocalVaultError('policy_denied', 404, 'Website login is unavailable');
          }
          const allowedLevel = this.humanWebsiteLoginPolicy.levelForFillFromCopies(row.agent_policy, item.agentPolicy, agentId, input.tabOrigin);
          const linkedUrl = item.integration?.integrationId === 'website' && typeof item.integration.properties?.website_url === 'string'
            ? item.integration.properties.website_url
            : undefined;
          const origins = [...this.websiteLoginMetadata.originsFromItemUris(item.uris),
            ...(linkedUrl ? [linkedUrl] : [])];
          const linkedAccountAllowsFill = !row.integration_ref ||
            (item.integration?.integrationId === 'website' && item.integration.accountId === accountId &&
              row.integration_ref === linkedRef &&
              this.websiteLoginMetadata.allowsLinkedHumanAutofill(item.integration.properties, agentId));
          if ((humanItemId && item.type !== 'login') || !linkedAccountAllowsFill || (allowedLevel !== 'autofill' && allowedLevel !== 'full') ||
              !origins.some(origin => this.websiteLoginMetadata.matchesHumanLoginSite(origin, input.tabOrigin))) {
            throw new LocalVaultError('policy_denied', 404, 'Website login is unavailable');
          }
          // askFirst has no item-bound one-use approval flow on this endpoint.
          // Report that only after the caller and destination are otherwise authorized,
          // so an unauthorized/nonexistent item has the same generic refusal.
          if (this.humanWebsiteLoginPolicy.parse(row.agent_policy)?.askFirst || item.agentPolicy?.askFirst) {
            throw new LocalVaultError('approval_required', 428, 'Website login requires one-use owner approval');
          }
        } else {
          if (item.integration?.integrationId !== 'website' || item.integration.accountId !== accountId) {
            throw new LocalVaultError('policy_denied', 404, 'Website login is unavailable');
          }
          if (!this.websiteLoginMetadata.matchesSite(item.integration.properties?.website_url, input.tabOrigin)) {
            throw new LocalVaultError('policy_denied', 403, 'Website login is unavailable');
          }
        }

        username = BrokerCredentialFields.credentialField(item, 'username') ?? '';
        password = BrokerCredentialFields.credentialField(item, 'password') ?? '';
        if (!username || !password || Buffer.byteLength(username) + Buffer.byteLength(password) > MAX_CREDENTIAL_BYTES) {
          throw new LocalVaultError('credential_field_missing', 400, 'Website login is incomplete');
        }

        const ciphertext = this.envelopeCipher.prepare(input.publicKey, username, password);
        this.host.requireGeneration(generation);

        return {
          ...ciphertext,
          accountNameSafe: this.isAccountNameSafe(input.displayNameCandidate, accountId, username),
        };
      } catch (error) {
        if (error instanceof LocalVaultError) throw error;
        throw new LocalVaultError('invalid_operation', 400, 'Website login fill could not be prepared');
      } finally {
        this.clearItemCredentials(item);
        plaintextText = '';
        username = '';
        password = '';
      }
    });
  }

  private isAccountNameSafe(candidate: string | undefined, accountId: string, username: string): boolean {
    const name = typeof candidate === 'string' ? candidate.trim() : '';
    if (!name || name.toLowerCase() === accountId.toLowerCase()) return false;
    return !username.trim() || !name.toLowerCase().includes(username.trim().toLowerCase());
  }

  private clearItemCredentials(item: VaultItemPlaintext | undefined): void {
    if (!item) return;
    item.username = '';
    item.password = '';
    const properties = item.integration?.properties;
    if (properties) {
      if (Object.hasOwn(properties, 'username')) properties.username = '';
      if (Object.hasOwn(properties, 'password')) properties.password = '';
    }
  }
}
