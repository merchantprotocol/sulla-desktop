// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Birch OAuth 2.1 provider for the Birch Paid Ads MCP server (https://mcp.bir.ch/mcp).
//
// Birch uses a public PKCE (S256) client created via RFC 7591 Dynamic Client
// Registration bound to each ephemeral loopback callback URI. Tokens remain
// exclusively inside the birch/<accountId> Vault item.

import { birchTeardownRegistry, type BirchTeardownRegistry } from '../birchTeardownRegistry';
import { OAuthProvider, type OAuthProviderConfig, type OAuthProviderHookContext } from '../OAuthProvider';
import { registerOAuthProvider } from '../registry';

const BIRCH_MCP_RESOURCE = 'https://mcp.bir.ch/mcp';

export class BirchOAuthProvider extends OAuthProvider {
  readonly config: OAuthProviderConfig = {
    id:                         'birch',
    name:                       'Birch',
    authorizeUrl:               'https://app.bir.ch/oauth/authorize',
    tokenUrl:                   'https://app.bir.ch/oauth/token',
    revokeUrl:                  'https://app.bir.ch/oauth/revoke',
    registrationEndpoint:       'https://app.bir.ch/oauth/register',
    scopes:                     ['mcp_read', 'mcp_write'],
    scopeSeparator:             ' ',
    clientAuthMethod:           'none',
    usePKCE:                    true,
    extraAuthorizeParams:       { resource: BIRCH_MCP_RESOURCE },
    extraTokenParams:           { resource: BIRCH_MCP_RESOURCE },
    registrationClientMetadata: {
      client_name:                'Sulla Desktop',
      grant_types:                ['authorization_code', 'refresh_token'],
      response_types:             ['code'],
      token_endpoint_auth_method: 'none',
      scope:                      'mcp_read mcp_write',
    },
    refreshBufferSeconds: 300,
  };

  constructor(private readonly teardownRegistry: BirchTeardownRegistry = birchTeardownRegistry) {
    super();
  }

  override buildAuthorizeUrl(
    clientId: string,
    redirectUri: string,
    state: string,
    extraScopes: string[] = [],
    codeChallenge?: string,
  ): string {
    const uniqueExtraScopes = extraScopes.filter(scope => !this.config.scopes.includes(scope));
    return super.buildAuthorizeUrl(clientId, redirectUri, state, uniqueExtraScopes, codeChallenge);
  }

  override async onTokensRevoked(context?: Partial<OAuthProviderHookContext>): Promise<void> {
    await this.teardownRegistry.teardown(context?.accountId || 'default');
  }
}

const instance = new BirchOAuthProvider();
registerOAuthProvider(instance);

export default instance;
