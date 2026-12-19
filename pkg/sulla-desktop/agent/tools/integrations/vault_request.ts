// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { configuredVaultBrokerProvider } from '../../../vault-broker';
import { VaultAskFirstApprovalBridge } from '../../services/VaultAskFirstApprovalBridge';
import type { VaultAskFirstExecutor } from '../../services/VaultAskFirstApprovalTypes';
import { BaseTool, type ToolResponse } from '../base';
import { scopeItemExecutionContext } from '../credentialScope';

export class VaultRequestWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly approvalBridge: VaultAskFirstExecutor = VaultAskFirstApprovalBridge.createDesktop(),
  ) {
    super();
  }

  protected async _validatedCall(input: Record<string, unknown>): Promise<ToolResponse> {
    if (!this.executionContext) throw new Error('Vault item tools require a verified execution context');
    const context = await scopeItemExecutionContext(this.executionContext, String(input.item));
    const broker = configuredVaultBrokerProvider.requireConfiguredCredentialBroker();
    const headers = (input.headers ?? {}) as Record<string, string>;
    if (Object.values(headers).some(value => typeof value !== 'string')) throw new Error('Headers must contain string values');
    const itemId = context.credential_scope!.item_id;
    const url = String(input.url);
    const method = String(input.method);
    const metadata = (this.state as { metadata?: { threadId?: string; wsChannel?: string } } | null)?.metadata;
    const signal = this.approvalSignal;
    const result = await this.approvalBridge.executeWithApproval({
      conversationId:  this.executionContext.thread_id || metadata?.threadId,
      channel:         metadata?.wsChannel,
      toolName:        this.name || 'vault_request',
      signal,
      humanWaitScope:  this.humanWaitScope,
      fallbackRequest: {
        method,
        url,
        ref: { itemId },
      },
      execute: approvalId => {
        const request = broker.requestFor(context, {
          operation:    'item.http',
          ref:          { itemId },
          url,
          method,
          headers,
          body:         input.body,
          injections:   [],
          responseType: 'json',
          ...(approvalId ? { approvalId } : {}),
        });
        return signal ? broker.execute(request, signal) : broker.execute(request);
      },
    });
    return { successBoolean: true, responseString: JSON.stringify(result) };
  }
}
