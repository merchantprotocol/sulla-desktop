// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export {
  TwilioNumberWebhookGuard,
  type ArmVoiceWebhookInput,
  type ArmVoiceWebhookResult,
  type ResolvePhoneNumberSidInput,
  type ResolvedPhoneNumber,
  type RestoreNumberWebhookInput,
  type RestoreNumberWebhookResult,
  type RestoreToForwardUrlInput,
  type RestoreToForwardUrlResult,
  type TwilioNumberApiAdapter,
  type TwilioNumberWebhookGuardOptions,
  type TwilioNumberWebhookSnapshot,
  type TwilioWebhookGuardLogger,
} from './TwilioNumberWebhookGuard';
export {
  TwilioTunnelSupervisor,
  type TwilioTunnelLogger,
  type TwilioTunnelSpawnFn,
  type TwilioTunnelStartOptions,
  type TwilioTunnelStartResult,
  type TwilioTunnelSupervisorOptions,
  type TwilioTunnelUnexpectedExitInfo,
} from './TwilioTunnelSupervisor';
export { TwilioVoiceBridgeProviderRegistry } from './TwilioVoiceBridgeProviderRegistry';
export {
  TwilioVoiceShutdownRegistry,
  type TwilioVoiceShutdownHandler,
  type TwilioVoiceShutdownSummary,
} from './TwilioVoiceShutdownRegistry';
