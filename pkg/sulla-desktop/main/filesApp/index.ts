// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Keep this barrel strictly pure-Node-safe (no runtime imports of Electron,
// logging, or IPC/WS adapters). Main-process Electron consumers should import
// FilesAppBridgeService, FilesAppChatRelay, and FilesAppIpcHandlers directly
// from their respective submodules.
export type {
  FilesAppBridgeEventSink,
  FilesAppBridgeService,
  FilesAppBridgeServiceDependencies,
} from './FilesAppBridgeService';
export type {
  FilesAppAgentAvailabilityResult,
  FilesAppAgentLookupPort,
  FilesAppAgentRecord,
  FilesAppChatEventEmitter,
  FilesAppChatHistoryPort,
  FilesAppChatRelay,
  FilesAppChatRelayDependencies,
  FilesAppChatWsMessage,
  FilesAppChatWsPort,
  FilesAppSleepHoldPort,
} from './FilesAppChatRelay';
export {
  FilesAppClientShim,
  type FilesAppClientShimBootstrapInput,
} from './FilesAppClientShim';
export {
  FilesAppFilesService,
  type FilesAppChangeFeedFactory,
  type FilesAppChangeFeedHandle,
  type FilesAppFileChangedCallback,
} from './FilesAppFilesService';
export {
  FilesAppGrantStore,
  type FilesAppGrantMutationInput,
} from './FilesAppGrantStore';
export type {
  FilesAppIpcHandlers,
  FilesAppIpcHandlersDependencies,
  FilesAppIpcRegistrar,
} from './FilesAppIpcHandlers';
export {
  FilesAppManifestParser,
  type FilesAppManifestParseResult,
} from './FilesAppManifestParser';
export {
  FilesAppPathPolicy,
  type FilesAppAllowedPageResult,
  type FilesAppDataAccessMode,
  type FilesAppDataPathResult,
  type FilesAppRootFolderValidationResult,
  type FilesAppSubpathResult,
} from './FilesAppPathPolicy';
export {
  FilesAppRateLimiter,
  type FilesAppChatTurnAcquireResult,
  type FilesAppWriteRateResult,
} from './FilesAppRateLimiter';
export {
  FilesAppSessionRegistry,
  type FilesAppCreateSessionInput,
  type FilesAppSessionRecord,
} from './FilesAppSessionRegistry';
export {
  FilesAppTeardownBus,
  getFilesAppTeardownBus,
  type FilesAppTeardownListener,
  type FilesAppTeardownReason,
} from './FilesAppTeardownBus';
