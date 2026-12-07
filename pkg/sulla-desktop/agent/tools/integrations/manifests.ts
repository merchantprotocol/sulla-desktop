// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolManifest } from '../registry';

export const integrationsToolManifests: ToolManifest[] = [
  {
    name:        'vault_read_secrets',
    description: 'Retrieve the credentials and connection status for a specific integration. Shows all accounts if multiple exist, with the active account highlighted. Returns each credential property name, title, type, whether it is required, and its stored value.',
    category:    'vault',
    schemaDef:   {
      account_type:    { type: 'string', description: "The slug identifier of the integration (e.g. 'slack', 'github', 'hubspot')" },
      account_id:       { type: 'string', optional: true, description: 'Optional account ID to get credentials for a specific account. Defaults to the active account.' },
      include_secrets:  { type: 'boolean', optional: true, description: 'When true, returns the full decrypted values for password/secret fields. Defaults to false, which masks sensitive values.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./vault_read_secrets'),
  },
  {
    name:        'vault_is_enabled',
    description: 'Check whether a specific integration is enabled (connected). Returns the enabled status along with connection timestamps.',
    category:    'vault',
    schemaDef:   {
      account_type: { type: 'string', description: "The slug identifier of the integration (e.g. 'slack', 'github', 'hubspot')" },
    },
    operationTypes: ['read'],
    loader:         () => import('./integration_is_enabled'),
  },
  {
    name:        'vault_list_accounts',
    description: 'List all accounts configured for an integration. Shows account labels, connection status, and which account is currently active. Use this when an integration has multiple accounts (e.g. multiple Gmail accounts).',
    category:    'vault',
    schemaDef:   {
      account_type: { type: 'string', description: "The slug identifier of the integration (e.g. 'gmail', 'slack')" },
    },
    operationTypes: ['read'],
    loader:         () => import('./list_vault_accounts'),
  },
  {
    name:        'vault_set_active_account',
    description: 'Set which account is active for an integration. After setting the active account, all subsequent tool calls for that integration will automatically use its credentials. Use vault/list_accounts first to see available accounts.',
    category:    'vault',
    schemaDef:   {
      account_type: { type: 'string', description: "The slug identifier of the integration (e.g. 'gmail', 'slack')" },
      account_id:       { type: 'string', description: 'The account_id to set as active (from vault/list_accounts)' },
    },
    operationTypes: ['update'],
    loader:         () => import('./set_active_integration_account'),
  },
  {
    name:        'vault_set_credential',
    description: 'Store or update a credential for an integration account. The value is encrypted in the vault and never appears in conversation after this call. Use this to save API keys, bearer tokens, base URLs, or custom account types not present in the integration catalog. In container-vault mode writes are ingress-only. Cannot change llm_access or agents (user-only); overwriting an existing secret requires confirm:true. To save a website login you can reuse with vault/autofill, prefer vault/create_password with an https url; with account_type "website" set website_url, account_label, username and password on one account_id.',
    category:    'vault',
    schemaDef:   {
      account_type: { type: 'string', description: "The slug identifier of the integration (e.g. 'twenty', 'slack', 'github')" },
      property:         { type: 'string', description: "The credential property name (e.g. 'bearer_token', 'api_key', 'base_url')" },
      value:            { type: 'string', description: 'The credential value to store. Will be encrypted in the vault.' },
      account_id:       { type: 'string', optional: true, description: 'Optional account ID. Defaults to the active account.' },
      confirm:          { type: 'boolean', optional: true, description: 'Required (true) to overwrite an existing, different secret value. Only set when the user asked for the change.' },
    },
    operationTypes: ['update'],
    loader:         () => import('./integration_set_credential'),
  },
  {
    name: 'vault_create_password',
    description: 'Create a password item in the human Passwords/Vault UI. This is ingress-only: the password is encrypted by Vault, never echoed in the result, logs, or tool card. For a website login, pass an http/https sign-in url and username. The returned item ID is also that login\'s account_id: vault/list shows it and vault/autofill accepts it as account_id. Other agents can use it only after the human adds them to its allow-list. Use vault/generate_password instead when the agent must not see the password.',
    category: 'vault', schemaDef: {
      title: { type: 'string', description: 'Name shown in the Passwords UI' },
      username: { type: 'string', optional: true, description: 'Optional login username' },
      url: { type: 'string', optional: true, description: 'Website sign-in URL (http or https). Makes this a website login you can autofill on that host; include username too.' },
      notes: { type: 'string', optional: true, description: 'Optional encrypted notes' },
      folder: { type: 'string', optional: true, description: 'Optional folder name' },
      tags: { type: 'array', items: { type: 'string' }, optional: true, description: 'Optional tags' },
      password: { type: 'string', description: 'Password to store; never returned' },
    }, operationTypes: ['create'], loader: () => import('./vault_create_password'),
  },
  {
    name: 'vault_generate_password',
    description: 'Generate a strong password inside Vault and store it in the human Passwords UI without exposing it to the agent. Returns only the vault item id/reference. With an http/https url (and username), that returned ID is also the website login account_id shown by vault/list and accepted by vault/autofill.',
    category: 'vault', schemaDef: {
      title: { type: 'string', description: 'Name shown in the Passwords UI' },
      username: { type: 'string', optional: true, description: 'Optional login username' },
      url: { type: 'string', optional: true, description: 'Optional website URL' },
      notes: { type: 'string', optional: true, description: 'Optional encrypted notes' },
      folder: { type: 'string', optional: true, description: 'Optional folder name' },
      tags: { type: 'array', items: { type: 'string' }, optional: true, description: 'Optional tags' },
    }, operationTypes: ['create'], loader: () => import('./vault_generate_password'),
  },
  {
    name: 'vault_update_password',
    description: 'Rotate or update a vault password item previously created by this agent. Supply password, or generate:true to generate and store one entirely inside Vault. Never returns the secret; deletion remains human-only.',
    category: 'vault', schemaDef: {
      item_id: { type: 'string', description: 'Vault item id returned by create/generate' },
      password: { type: 'string', optional: true, description: 'New password; never returned' },
      generate: { type: 'boolean', optional: true, description: 'Generate the replacement inside Vault' },
      title: { type: 'string', optional: true, description: 'Name shown in the Passwords UI' },
      username: { type: 'string', optional: true, description: 'Optional login username' },
      url: { type: 'string', optional: true, description: 'Optional website URL' },
      notes: { type: 'string', optional: true, description: 'Optional encrypted notes' },
      folder: { type: 'string', optional: true, description: 'Optional folder name' },
      tags: { type: 'array', items: { type: 'string' }, optional: true, description: 'Optional tags' },
    }, operationTypes: ['update'], loader: () => import('./vault_update_password'),
  },
  {
    name:           'vault_list',
    description:    'List the saved website logins this agent may autofill: safe name and site origin (never usernames or passwords). Linked human logins omit their account ID; use the site origin with vault/autofill. Pass an account_id where shown to select a login. Includes website logins this agent saved with vault/create_password or vault/generate_password and a url. For API key items, use vault/list_api_keys and vault/request.',
    category:       'vault',
    schemaDef:      {},
    operationTypes: ['read'],
    loader:         () => import('./vault_list'),
  },
  {
    name: 'vault_list_api_keys',
    description: 'List vault API key and Login items opened to this agent for outbound API requests. Returns id, name, type, allowed hosts and rule metadata only; never secret values or sources.',
    category: 'vault', schemaDef: {}, operationTypes: ['read'],
    loader: () => import('./vault_list_api_keys'),
  },
  {
    name: 'vault_request',
    description: 'Call an HTTPS API using an owner-configured vault item without seeing its secret. Resolve an id or exact name from vault/list_api_keys. The vault enforces hosts, policy, approval and owner-declared auth rules.',
    category: 'vault',
    schemaDef: {
      item: { type: 'string', description: 'Item id or exact unique name from vault/list_api_keys' },
      method: { type: 'enum', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
      url: { type: 'string', description: 'HTTPS destination allowed by the item' },
      headers: { type: 'object', optional: true, description: 'Non-secret request headers; owner-declared auth headers override caller values' },
      body: { type: 'any', optional: true },
    },
    operationTypes: ['execute'], loader: () => import('./vault_request'),
  },
  {
    name:        'vault_autofill',
    description: 'Fill only: place a saved website login into the browser tab identified by the required assetId; there is no active-tab fallback. Use the account_id from vault/list or the item ID returned by vault/create_password. Matching is by the saved site rule (https://*.example.com covers subdomains, never the bare domain); origin, when given, must be the tab\'s own origin. Without account_id, matches the specified tab and prefers a login created by this agent. After filling, use browser/snapshot to get the restricted tab\'s exposed controls, click its Sign in/Continue control with browser/click, then call vault/login_outcome with the same assetId. The fill result reports per-field booleans and an initial unknown outcome; credentials never appear in the response. Outcome/authenticated values are heuristics, not proof of a session. The filled tab stays restricted; continue in a new tab. On refusal the error explains why and names the item when allowed.',
    category:    'vault',
    schemaDef:   {
      origin:     { type: 'string', optional: true, description: 'Website origin to match (e.g. "https://github.com"). If omitted, autofill uses the current tab host.' },
      account_id: { type: 'string', optional: true, description: 'Specific website login ID from vault/list or vault/create_password. If omitted, prefers this agent\'s own login for the current host.' },
      assetId:    { type: 'string', description: 'Required browser tab assetId to fill, including a background tab. No active-tab fallback is available.' },
    },
    operationTypes: ['update'],
    loader:         () => import('./vault_autofill'),
  },
  {
    name:        'vault_login_outcome',
    description: 'Read the fixed-enum outcome of a login after vault/autofill. First click the exposed Sign in/Continue control in the same restricted browser tab, then call with that tab\'s same assetId. The observer verifies the same origin and fill generation and returns only outcome/outcome_reason enums (never page text). An accepted outcome is a heuristic based on document navigation and is not proof of a session; this observer does not verify that you clicked a control. Unknown or timed_out is not proof of failure; call again if the page is still settling. This tool does not click or submit anything.',
    category:    'vault',
    schemaDef:   {
      assetId: { type: 'string', description: 'The same browser tab assetId that vault/autofill filled.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./vault_login_outcome'),
  },
  {
    name:        'vault_delete_credential',
    description: 'Delete a single credential property from the vault. Destructive — refuses without {"confirm":true}. Only removes the specified property on the specified account; other properties and other accounts on the same integration are untouched. Anything using that credential will stop working until it is re-entered.',
    category:    'vault',
    schemaDef:   {
      account_type: { type: 'string', description: "The integration slug (e.g. 'github', 'slack')." },
      property:     { type: 'string', description: "The credential key to delete (e.g. 'api_token', 'bot_token')." },
      account_id:   { type: 'string', optional: true, description: 'Specific account to target. Defaults to the active account.' },
      confirm:      { type: 'boolean', description: 'Must be true to actually delete — guards against accidents.' },
    },
    operationTypes: ['delete'],
    loader:         () => import('./vault_delete_credential'),
  },
];
