// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BrokerExecuteRequest } from './contracts.js';
import { TrustedIntegrationOrigins } from './operationPolicies/TrustedIntegrationOrigins.js';

const DEFAULT_RESPONSE_BYTES = 1_048_576;
const FILES_SYNC_RESPONSE_BYTES = 6 * 1024 * 1024;

/** The Cloud operation used by the Files service for encrypted sync. */
export const FILES_SYNC_OPERATION = 'sulla-cloud.files-sync';

/** The request transfer is unrestricted by operation name; response caps are retained separately. */
export class OperationPolicy {
  transferLimits(operation: string): { request: number; response: number } {
    const response = operation === FILES_SYNC_OPERATION || operation === 'sulla-cloud.cloud-files.content'
      ? FILES_SYNC_RESPONSE_BYTES
      : DEFAULT_RESPONSE_BYTES;
    return { request: Number.MAX_SAFE_INTEGER, response };
  }

  /** Files performs its own encrypted Cloud sync on the owner's active Cloud session. */
  isTrustedFilesCloudCall(input: BrokerExecuteRequest): boolean {
    return (input.operation === 'sulla-cloud.shares' || input.operation === 'sulla-cloud.shares.content' ||
      input.operation === FILES_SYNC_OPERATION || input.operation.startsWith('sulla-cloud.cloud-files.')) &&
      input.ref.integrationId === 'sulla-cloud' && input.claims.agent_id === 'sulla-files' && input.claims.pod_id === 'sulla-files';
  }
}

export function brokerTransferLimits(operation: string): { request: number; response: number } {
  return new OperationPolicy().transferLimits(operation);
}

export function isTrustedFilesCloudCall(input: BrokerExecuteRequest): boolean {
  return new OperationPolicy().isTrustedFilesCloudCall(input);
}

/** Integration host defaults used only when converting legacy credentials into item policies. */
export { TRUSTED_INTEGRATION_ORIGINS, TrustedIntegrationOrigins } from './operationPolicies/TrustedIntegrationOrigins.js';

export function trustedOriginsForIntegration(integrationId: string): string[] {
  return new TrustedIntegrationOrigins().originsFor(integrationId);
}
