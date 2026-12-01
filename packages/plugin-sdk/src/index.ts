// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Browser-safe entry: the client and protocol types. Node tooling lives in ./tooling.
export * from './protocol/v1.js';
export { SullaPluginError, SullaPluginErrorMapper } from './client/SullaPluginError.js';
export { TopicSubscriptions, type SubscribableTopic } from './client/TopicSubscriptions.js';
export {
  SullaPluginClient, HostApi, ThemeApi, ChatApi, NavigateApi, StorageApi, type SullaPluginClientOptions,
} from './client/SullaPluginClient.js';
export { BridgeTransport, CounterRequestIds, type BridgeTransportOptions, type PluginWireChannel, type RequestIdSource } from './transport/BridgeTransport.js';
