// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { configuredVaultBrokerProvider } from '../../vault-broker';
import { throwIfAborted } from './AbortService';
import { BaseTool } from '../tools/base';
import type { BaseThreadState } from '../nodes/Graph';

const WEBSITE_TOOLS = ['vault_list', 'vault_autofill'];
const ACCOUNT_TOOLS = ['vault_list_accounts', 'vault_set_active_account', 'vault_is_enabled', 'vault_read_secrets'];

/** Issues a website-only Vault context from trusted graph state, never from tool arguments. */
export class WebsiteMetadataContextIssuer {
  constructor(private readonly broker: Pick<typeof configuredVaultBrokerProvider, 'issueLocalBrokerContext'> = configuredVaultBrokerProvider) {}

  async invokeTool(tool: Pick<BaseTool, 'invoke'>, args: unknown, state: BaseThreadState, signal = state.metadata.options?.abort?.signal) {
    if (tool instanceof BaseTool && tool.metadata.category === 'vault' && !tool.executionContext) {
      tool.executionContext = await this.issueForTool(tool.name, args, state.metadata, signal);
    }
    throwIfAborted(signal);
    return tool.invoke(args, state);
  }

  async issueForTool(name: string, args: unknown, metadata: BaseThreadState['metadata'], signal?: AbortSignal) {
    if (!WEBSITE_TOOLS.includes(name) && (!ACCOUNT_TOOLS.includes(name) || !this.targetsWebsite(args))) return undefined;
    const agentId = (metadata.agentId ?? metadata.wsChannel)?.trim();
    const threadId = metadata.threadId?.trim();
    if (!agentId || !threadId) return undefined;

    try {
      return await this.broker.issueLocalBrokerContext({
        agentId,
        podId: `desktop:${ threadId }`,
        threadId,
        credentialScope: { integration_id: 'website' },
        signal,
      });
    } catch {
      // An unavailable issuer is not a reason to use owner/settings metadata.
      return undefined;
    }
  }

  private targetsWebsite(args: unknown): boolean {
    try {
      const input = (typeof args === 'string' ? JSON.parse(args) : args) as
        { account_type?: unknown; input?: { account_type?: unknown } } | undefined;
      return (input?.account_type ?? input?.input?.account_type) === 'website';
    } catch {
      return false;
    }
  }
}
