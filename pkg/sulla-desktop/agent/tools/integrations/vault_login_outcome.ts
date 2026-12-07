// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';
import { WebsiteLoginAutofillHandler } from '@pkg/main/startup/VaultTransferIpc';
import type { WebsiteLoginFillObservation } from '@pkg/main/startup/WebsiteLoginFillOutcomeObserver';
import { WebsiteLoginVisibleError } from '@pkg/main/startup/WebsiteLoginVisibleError';
import { TabAccessPolicy } from '@pkg/main/browserTabs/TabAccessPolicy';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';

import { getIntegrationService } from '../../services/IntegrationService';
import { getVaultKeyService } from '../../services/VaultKeyService';
import { BaseTool, ToolResponse } from '../base';

type OutcomeHandler = Pick<WebsiteLoginAutofillHandler, 'inspectOutcome'>;
type OutcomeHandlerFactory = () => OutcomeHandler;

/** Reads fixed outcome codes from the caller-owned, already filled tab. */
export class VaultLoginOutcomeWorker extends BaseTool {
  name = '';
  description = '';

  private readonly handlerFactory: OutcomeHandlerFactory;

  constructor(handlerFactory?: OutcomeHandlerFactory) {
    super();
    this.handlerFactory = handlerFactory ?? (() => new WebsiteLoginAutofillHandler(
      getIntegrationService,
      BrowserTabViewManager.getInstance(),
      () => getVaultKeyService().isUnlocked(),
    ));
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const assetId = typeof input?.assetId === 'string' ? input.assetId.trim() : '';
    if (!assetId) return this.result({ outcome: 'unknown', outcome_reason: 'none' });

    try {
      tabRegistry.assertCanAccess(assetId, TabCaller.fromToolState(this.state));
    } catch {
      return { successBoolean: false, responseString: TabAccessPolicy.refusalMessage };
    }

    try {
      const observation = await this.handlerFactory().inspectOutcome(assetId);
      return this.result(observation);
    } catch {
      return this.result({ outcome: 'unknown', outcome_reason: 'none' });
    }
  }

  private result(observation: Pick<WebsiteLoginFillObservation, 'outcome' | 'reason'>): ToolResponse {
    const outcomes = ['accepted', 'rejected', 'mfa_required', 'timed_out', 'unknown'] as const;
    const outcome = outcomes.includes(observation.outcome) ? observation.outcome : 'unknown';
    const result = { outcome, outcome_reason: WebsiteLoginVisibleError.reason(observation.reason) };
    return {
      successBoolean: true,
      responseString: `outcome=${ result.outcome }; outcome_reason=${ result.outcome_reason }`,
      result,
    };
  }
}
