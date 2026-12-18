// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export {
  FilesAppBridgeService,
  type FilesAppBridgeEventSink,
  type FilesAppBridgeServiceDependencies,
} from './FilesAppBridgeService';
export {
  FilesAppChatRelay,
  type FilesAppAgentAvailabilityResult,
  type FilesAppAgentLookupPort,
  type FilesAppAgentRecord,
  type FilesAppChatEventEmitter,
  type FilesAppChatHistoryPort,
  type FilesAppChatRelayDependencies,
  type FilesAppChatWsMessage,
  type FilesAppChatWsPort,
  type FilesAppSleepHoldPort,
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
export {
  FilesAppIpcHandlers,
  type FilesAppIpcHandlersDependencies,
  type FilesAppIpcRegistrar,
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
