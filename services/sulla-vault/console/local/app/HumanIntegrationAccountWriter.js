// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Applies account-form deltas inside the isolated, owner-authenticated Vault renderer.
export class HumanIntegrationAccountWriter {
  constructor(api) {
    this.api = api;
  }

  async execute(request) {
    const value = typeof request === 'string' ? JSON.parse(request) : request;
    if (value?.operation === 'revision') return this.readRevision(value);
    if (value?.operation === 'save') return this.save(value);
    throw new Error('The account edit request is invalid.');
  }

  async readRevision(request) {
    const integrationId = this.identifier(request?.integrationId);
    const accountId = this.identifier(request?.accountId);
    const listed = await this.api.request('/v1/human/items');
    const matches = this.matches(listed?.items, integrationId, accountId);
    if (matches.length === 0) throw new Error('This integration account is no longer available.');
    if (matches.length !== 1) throw new Error('This integration account is ambiguous. Reload and try again.');

    const revision = Number(matches[0].revision);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new Error('The Vault could not confirm this account revision.');
    }
    return { revision };
  }

  async save(request) {
    const input = this.validate(request);
    const listed = await this.api.request('/v1/human/items');
    const matches = this.matches(listed?.items, input.integrationId, input.accountId);
    if (matches.length === 0) throw new Error('This integration account is no longer available.');
    if (matches.length !== 1) throw new Error('This integration account is ambiguous. Reload and try again.');

    const listedRevision = Number(matches[0].revision);
    if (!Number.isSafeInteger(listedRevision) || listedRevision < 1 || listedRevision !== input.expectedRevision) {
      throw new Error('This account changed while you were editing it. Reload and try again.');
    }

    const itemId = matches[0].id;
    const revealed = await this.api.revealItem(itemId);
    if (revealed?.revision !== input.expectedRevision ||
        revealed?.item?.integration?.integrationId !== input.integrationId ||
        revealed?.item?.integration?.accountId !== input.accountId) {
      throw new Error('This account changed while you were editing it. Reload and try again.');
    }

    const item = revealed.item;
    const properties = Object.assign(Object.create(null), item.integration.properties || {});
    for (const [property, value] of Object.entries(input.values)) properties[property] = value;
    for (const property of input.deletedProperties) delete properties[property];
    if (input.accountLabel !== undefined) properties.account_label = input.accountLabel;
    item.integration.properties = properties;
    if (input.accountLabel !== undefined) item.name = input.accountLabel;

    const saved = await this.api.request(`/v1/human/items/${encodeURIComponent(itemId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ item, revision: input.expectedRevision }),
    });
    if (!Number.isSafeInteger(saved?.revision) || saved.revision <= input.expectedRevision) {
      throw new Error('The Vault did not confirm the account save.');
    }

    // The owner form needs only the revision. Never return the revealed item or its values.
    return { revision: saved.revision };
  }

  validate(request) {
    const value = typeof request === 'string' ? JSON.parse(request) : request;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('The account edit request is invalid.');
    const integrationId = this.identifier(value.integrationId);
    const accountId = this.identifier(value.accountId);
    if (!Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 1) throw new Error('The account edit revision is invalid.');

    const inputValues = value.values;
    if (!inputValues || typeof inputValues !== 'object' || Array.isArray(inputValues)) throw new Error('The account changes are invalid.');
    const entries = Object.entries(inputValues);
    if (entries.length > 200 || entries.some(([property, fieldValue]) =>
      !/^[A-Za-z0-9_.-]{1,128}$/.test(property) || typeof fieldValue !== 'string' || fieldValue.length > 100_000)) {
      throw new Error('The account changes are invalid.');
    }

    if (!Array.isArray(value.deletedProperties) || value.deletedProperties.length > 200) throw new Error('The account deletions are invalid.');
    const deletedProperties = new Set();
    for (const property of value.deletedProperties) {
      if (typeof property !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(property) ||
          property === 'llm_access' || property === 'agents' || Object.hasOwn(inputValues, property)) {
        throw new Error('The account deletions are invalid.');
      }
      deletedProperties.add(property);
    }

    let accountLabel;
    if (value.accountLabel !== undefined) {
      if (typeof value.accountLabel !== 'string' || !value.accountLabel.trim() || value.accountLabel.length > 120) {
        throw new Error('The account label is invalid.');
      }
      accountLabel = value.accountLabel.trim();
    }

    if (!entries.length && !deletedProperties.size && accountLabel === undefined) throw new Error('There are no account changes to save.');
    return {
      integrationId,
      accountId,
      expectedRevision: value.expectedRevision,
      values: Object.fromEntries(entries),
      deletedProperties: [...deletedProperties],
      accountLabel,
    };
  }

  identifier(candidate) {
    if (typeof candidate !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(candidate)) {
      throw new Error('The account edit request is invalid.');
    }
    return candidate;
  }

  matches(items, integrationId, accountId) {
    return (Array.isArray(items) ? items : []).filter(item =>
      item?.integration?.integrationId === integrationId && item?.integration?.accountId === accountId);
  }
}
