// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export { VaultBrokerError } from './VaultBrokerError';

export type {
  BrokerApprovalResponse,
  BrokerClaims,
  BrokerCredentialRef,
  BrokerExecuteRequest,
  BrokerExecuteResponse,
  BrokerItemListResponse,
  BrokerIntegrationMetadataResponse,
  BrokerVaultItemWriteRequest,
  BrokerVaultItemUpdateRequest,
  BrokerVaultItemWriteResponse,
  BrokerIntegrationCredentialWriteRequest,
  BrokerInjection,
  BrokerRelayCreateRequest,
  BrokerRelayCreateResponse,
  BrokerRelaySendRequest,
  BrokerWebsiteLoginFillAction,
  LocalVaultErrorResponse,
  SullaCloudSessionAdoptRequest,
  SullaCloudSessionResponse,
  SullaCloudDesktopRequest,
} from '../../../services/sulla-vault/src/contracts';
export type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
export {
  ProviderCliBridgeService,
  ProviderBridgeAuthorizeUnavailableError,
  ProviderBridgeRevokedError,
  type ProviderCliAuthMode,
  type ProviderCliBridgeIdentity,
  type ProviderCliBridgeLease,
  type ProviderCliBridgeOptions,
  type ProviderCliIntegration,
  type ProviderCliName,
  type ProviderCliOpaqueConfig,
} from './providerCliBridge';

/** Desktop always uses its local container vault; hosted vault mode moved to merchantprotocol/sulla-server. */
export function usesContainerVaultAuthority(): boolean {
  return true;
}

export {
  LocalVaultBrokerClient,
  VaultApprovalRequiredError,
  type VaultBrokerServiceIdentity,
  type VaultBrokerIdentityProvider,
  type VaultBrokerFetch,
  type VaultRelayEvent,
} from './LocalVaultBrokerClient';
export { configuredVaultBrokerProvider, VaultBrokerServiceProvider } from './VaultBrokerServiceProvider';
export type { VaultBrokerIdentityContextInput } from './VaultBrokerServiceProvider';
export { LocalVaultApprovalClient } from './LocalVaultApprovalClient';
import { LocalVaultApprovalClient } from './LocalVaultApprovalClient';
