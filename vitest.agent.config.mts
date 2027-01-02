// SPDX-License-Identifier: GPL-2.0-or-later
// Vitest config for the agent-runtime test suite (OOP rebuild plan §4/§11).
// Tests live under pkg/sulla-desktop/agent/tests/** and run in GitHub CI
// (.github/workflows/agent-tests.yml) against a real Postgres service.
import fs, { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { compileScript, compileTemplate, parse, registerTS, type SFCScriptCompileOptions } from '@vue/compiler-sfc';
import { transformWithEsbuild, type Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import yaml from 'yaml';

import { AgentShardSequencer } from './scripts/pr-shard-telemetry.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));

// Compiles .vue SFCs for agent specs that mount components (e.g. Unit/Studio/StudioLivePage.spec.ts).
// Dropped by #2090 by accident; without it `yarn test:agent` fails to load any .vue import.
class VueSfcTestPlugin implements Plugin {
  readonly name = 'sulla-vue-sfc-tests';
  readonly enforce = 'pre' as const;
  // Vitest loads compiler-sfc's ESM build, which has no default file system, so
  // `defineProps<ImportedType>()` can't resolve the type without these (as @vitejs/plugin-vue passes).
  private readonly fileSystem: NonNullable<SFCScriptCompileOptions['fs']> = {
    fileExists: file => fs.existsSync(file),
    readFile:   file => fs.readFileSync(file, 'utf8'),
    realpath:   file => fs.realpathSync(file),
  };

  constructor() {
    // Non-relative type imports (e.g. `@pkg/...`) resolve through TypeScript, as in @vitejs/plugin-vue.
    registerTS(() => createRequire(import.meta.url)('typescript'));
  }

  async transform(source: string, id: string) {
    if (!id.endsWith('.vue')) return null;
    const { descriptor, errors } = parse(source, { filename: id });

    if (errors.length) throw errors[0];
    const componentId = `data-v-${ Buffer.from(id).toString('hex').slice(-8) }`;
    const script = descriptor.script || descriptor.scriptSetup
      ? compileScript(descriptor, { id: componentId, inlineTemplate: true, fs: this.fileSystem }).content
      : descriptor.template
        ? (() => {
          const compiled = compileTemplate({ source: descriptor.template!.content, filename: id, id: componentId });
          if (compiled.errors.length) throw compiled.errors[0];
          return `${ compiled.code }\nexport default { render };`;
        })()
        : 'export default {};';

    return transformWithEsbuild(script, id, { loader: descriptor.script?.lang === 'ts' || descriptor.scriptSetup?.lang === 'ts' ? 'ts' : 'js' });
  }
}

// Desktop webpack runs .yaml imports through js-yaml-loader. Vite otherwise
// parses those assets as JavaScript while collecting the related-test graph.
// Keep the equivalent module conversion scoped to the test config.
class YamlAssetTestPlugin implements Plugin {
  readonly name = 'sulla-yaml-asset-tests';
  readonly enforce = 'pre' as const;

  load(id: string) {
    const filename = id.split('?', 1)[0];

    if (!['.yaml', '.yml'].includes(path.extname(filename))) return null;

    const documents = yaml.parseAllDocuments(readFileSync(filename, 'utf8')).map(document => document.toJSON());
    const value = documents.length <= 1 ? documents[0] : documents;

    return `export default ${ JSON.stringify(value) };`;
  }
}

const agentTestConfig = defineConfig({
  plugins: [new VueSfcTestPlugin(), new YamlAssetTestPlugin()],
  resolve: {
    alias: [
      // Webpack raw-loads scripts by path; Vitest needs Vite's raw-text loader.
      { find: /^@pkg\/assets\/scripts\/([^?]+)$/, replacement: path.join(root, 'pkg/sulla-desktop/assets/scripts/$1') + '?raw' },
      { find: /^@pkg\/(.*)$/, replacement: path.join(root, 'pkg/sulla-desktop/$1') },
      { find: '@sulla/vault-crypto', replacement: path.join(root, 'packages/vault-crypto/src/index.ts') },
      // services/sulla-vault depends on this workspace package via file:, which the root install doesn't link.
      { find: '@sulla/vault-profiles', replacement: path.join(root, 'packages/vault-profiles/src/index.js') },
    ],
  },
  test: {
    include:         ['pkg/sulla-desktop/main/SullaUseCaseFilesEventActivation.spec.ts', 'pkg/sulla-desktop/main/sullaFilesCapture.spec.ts', 'pkg/sulla-desktop/main/trayPanel/afterCapture.spec.ts', 'pkg/sulla-desktop/main/trayPanel/captureOwnership.spec.ts', 'pkg/sulla-desktop/main/trayPanel/TrayPanelControllers.spec.ts', 'pkg/sulla-desktop/pages/capture-studio/services/*StreamRegistry.spec.ts', 'pkg/sulla-desktop/pages/capture-studio/services/CaptureSourceTileReplacer.spec.ts', 'pkg/sulla-desktop/pages/capture-studio/CaptureCanvas.spec.ts', 'pkg/sulla-desktop/pages/capture-studio/CameraBubble.spec.ts', 'pkg/sulla-desktop/pages/capture-studio/services/CaptureContextMenuRouter.spec.ts', 'pkg/sulla-desktop/pages/capture-studio/PlaybackTile.spec.ts', 'pkg/sulla-desktop/pages/capture-studio/services/PlaybackTileController.spec.ts', 'pkg/sulla-desktop/pages/capture-studio/services/RecorderChunkQueue.spec.ts', 'pkg/sulla-desktop/composables/TabCloseGuardRegistry.spec.ts', 'pkg/sulla-desktop/pages/capture-studio/effects/CaptureSessionLifecycle.spec.ts', 'pkg/sulla-desktop/pages/capture-studio/composables/useRecorder.spec.ts', 'pkg/sulla-desktop/pages/capture-studio/composables/useMicRecording.spec.ts', 'pkg/sulla-desktop/pages/capture-studio/services/CaptureAudioDriverOwnership.spec.ts', 'pkg/sulla-desktop/pages/capture-studio/services/PcmPauseTimeline.spec.ts', 'pkg/sulla-desktop/main/security/*.spec.ts', 'pkg/sulla-desktop/agent/tests/**/*.spec.ts', 'pkg/sulla-desktop/pages/chat/components/transcript/DetailedTraceProjection.spec.ts', 'pkg/sulla-desktop/pages/chat/components/transcript/DetailedTimelineProjection.spec.ts', 'pkg/sulla-desktop/pages/chat/components/transcript/traceDisclosure.spec.ts', 'pkg/sulla-desktop/pages/chat/components/transcript/ScrollPill.spec.ts', 'pkg/sulla-desktop/pages/chat/decisions/DecisionRoutePresenter.spec.ts', 'pkg/sulla-desktop/main/FilesPublishDecisionApplier.spec.ts', 'pkg/sulla-desktop/pages/chat/components/tool/ToolApproval.spec.ts', 'pkg/sulla-desktop/main/startup/WindowContextInitializer.spec.ts', 'pkg/sulla-desktop/main/audio-driver/VoiceTranscriptDelivery.spec.ts', 'pkg/sulla-desktop/main/audio-driver/service/whisper-transcribe.spec.ts', 'pkg/sulla-desktop/composables/voice/VoiceModeToggleController.spec.ts', 'pkg/sulla-desktop/agent/services/AgentRunLocationResolver.spec.ts', 'pkg/sulla-desktop/composables/MarketplaceSearchService.spec.ts', 'pkg/sulla-desktop/composables/ComposableStores.spec.ts', 'pkg/sulla-desktop/composables/useOAuthConnection.spec.ts', 'pkg/sulla-desktop/composables/MarketplaceListingRepository.spec.ts', 'pkg/sulla-desktop/composables/MarketplaceListingPresenter.spec.ts', 'pkg/sulla-desktop/composables/MarketplaceSearchController.spec.ts', 'pkg/sulla-desktop/main/marketplace/MarketplaceBrowseRowMapper.spec.ts', 'pkg/sulla-desktop/main/UseCaseSuggestionQuery.spec.ts', 'pkg/sulla-desktop/main/VaultFilesStartup.spec.ts', 'pkg/sulla-desktop/main/NativeSourceRevalidator.spec.ts', 'pkg/sulla-desktop/main/sullaFilesMountManager.spec.ts', 'pkg/sulla-desktop/main/SullaFilesDeadMountRecoveryService.spec.ts', 'pkg/sulla-desktop/main/sullaFilesBoundedResponse.spec.ts', 'pkg/sulla-desktop/main/sullaFilesDirectory.spec.ts', 'pkg/sulla-desktop/main/SullaFilesIpcProvider.spec.ts', 'pkg/sulla-desktop/main/SullaFilesIpcOriginalRevealService.spec.ts', 'pkg/sulla-desktop/main/SullaFilesIpcOpenedCopyService.spec.ts', 'pkg/sulla-desktop/main/SullaFilesIpcMediaService.spec.ts', 'pkg/sulla-desktop/main/SullaFilesIpcDownloadService.spec.ts', 'pkg/sulla-desktop/main/SullaFilesIpcLiveHandlers.spec.ts', 'pkg/sulla-desktop/main/SullaFilesIpcNativeSourceHandlers.spec.ts', 'pkg/sulla-desktop/main/SullaFilesIpcHandlers.spec.ts', 'pkg/sulla-desktop/main/SullaFilesIpcSharingHandlers.spec.ts', 'pkg/sulla-desktop/utils/sullaFilesPaths.spec.ts', 'pkg/sulla-desktop/utils/__tests__/UtilsServiceClasses.spec.ts', 'pkg/sulla-desktop/utils/__tests__/ScreenRecordingPermission.spec.ts', 'pkg/sulla-desktop/agent/services/VaultBootstrapRetry.spec.ts', 'pkg/sulla-desktop/agent/services/ServiceLifecycleManager.spec.ts', 'pkg/sulla-desktop/main/vaultBootstrapProcess.spec.ts', 'pkg/sulla-desktop/main/ChatFilesImporter.spec.ts', 'pkg/sulla-desktop/main/sullaFilesBackups.spec.ts', 'pkg/sulla-desktop/main/sullaFilesTlsRegistration.spec.ts', 'pkg/sulla-desktop/main/firstRunTraceRegistration.spec.ts', 'pkg/sulla-desktop/main/toolDecisionPortRegistration.spec.ts', 'pkg/sulla-desktop/agent/services/SullaFilesMaintenanceService.spec.ts', 'pkg/sulla-desktop/pages/files/composables/FilesOperationQueue.spec.ts', 'pkg/sulla-desktop/pages/files/composables/FilesExplorerInteractions.spec.ts', 'pkg/sulla-desktop/pages/files/browser/FilesBrowserController.spec.ts', 'pkg/sulla-desktop/pages/files/browser/FilesSelectionRange.spec.ts', 'pkg/sulla-desktop/pages/files/browser/FilesEntryKeyMap.spec.ts', 'pkg/sulla-desktop/pages/files/browser/FilesDropTargets.spec.ts', 'pkg/sulla-desktop/pages/files/browser/FilesNameRules.spec.ts', 'pkg/sulla-desktop/pages/files/browser/FilesOperationRequests.spec.ts', 'pkg/sulla-desktop/pages/files/browser/FilesCollisionDestinations.spec.ts', 'pkg/sulla-desktop/pages/files/editor/LiveDocument.spec.ts', 'pkg/sulla-desktop/pages/files/editor/DocumentEditorIntegrity.spec.ts', 'pkg/sulla-desktop/pages/files/editor/DocumentRemoteEditResolver.spec.ts', 'pkg/sulla-desktop/pages/files/editor/rich/ui/RichEditorBehavior.spec.ts', 'pkg/sulla-desktop/pages/files/editor/rich/ui/RichDocumentSession.spec.ts', 'pkg/sulla-desktop/pages/files/editor/rich/ui/RichKeyboardUx.spec.ts', 'pkg/sulla-desktop/pages/files/editor/rich/ui/RichTablePolish.spec.ts', 'pkg/sulla-desktop/pages/files/editor/rich/ui/RichSaveIntegrity.spec.ts', 'pkg/sulla-desktop/pages/files/editor/rich/ui/RichOverlayPlacement.spec.ts', 'pkg/sulla-desktop/pages/files/editor/CodeDocumentEditing.spec.ts', 'pkg/sulla-desktop/pages/files/editor/htmlNavigation.spec.ts', 'pkg/sulla-desktop/pages/files/DesktopFilesRecordMapper.spec.ts', 'pkg/sulla-desktop/pages/files/DesktopFilesIpcCommands.spec.ts', 'pkg/sulla-desktop/pages/files/SyntheticFilesDataSource.spec.ts', 'pkg/sulla-desktop/pages/files/synthetic/SyntheticValues.spec.ts', 'pkg/sulla-desktop/backend/sullaRuntime/*.spec.ts', 'pkg/sulla-desktop/backend/factory.spec.ts', 'pkg/sulla-desktop/backend/bundledImagesDiskSpace.spec.ts', 'pkg/sulla-desktop/backend/linux/*.spec.ts', 'pkg/sulla-desktop/backend/containerClient/mobyClient.spec.ts', 'pkg/sulla-desktop/backend/Repositories/*.spec.ts', 'pkg/sulla-desktop/main/ipc/IpcControllers.spec.ts', 'pkg/sulla-desktop/main/support/SupportDeviceIdentity.spec.ts', 'pkg/sulla-desktop/main/supportRemote.spec.ts', 'pkg/sulla-desktop/pages/SupportSessionReadiness.spec.ts', 'pkg/sulla-desktop/main/supportSessionIpc.spec.ts', 'pkg/sulla-desktop/main/ApiChatRunFactory.spec.ts', 'pkg/sulla-desktop/main/InstallIdStore.spec.ts', 'pkg/sulla-desktop/main/SupportTimelineRecorder.spec.ts', 'pkg/sulla-desktop/main/E2eTraceWriter.spec.ts', 'pkg/sulla-desktop/main/FailureLifecycle.spec.ts', 'pkg/sulla-desktop/main/StatefulCliWorkflowDispatcher.spec.ts', 'pkg/sulla-desktop/main/InstallPingScheduler.spec.ts', 'pkg/sulla-desktop/composables/preferences/__tests__/*.spec.ts', 'pkg/sulla-desktop/backend/windows/*.spec.ts', 'scripts/lib/windows-pe-audit.spec.ts', 'services/sulla-tools/src/imageImportBoundary.spec.ts', 'services/sulla-tools/src/toolDecisionPortRegistration.spec.ts', 'services/sulla-workflows/src/MachineWorkflowAdmission.spec.ts', 'pkg/sulla-desktop/agent/files/FilesListingPager.spec.ts', 'pkg/sulla-desktop/main/cloud/orgFiles/__tests__/OrgFilesKeyring.spec.ts', 'pkg/sulla-desktop/agent/tests/Feature/Cloud/DevicesPanelErrorMapper.spec.ts', 'pkg/sulla-desktop/main/cloud/orgFiles/__tests__/OrgCollectionSyncDriver.spec.ts', 'pkg/sulla-desktop/main/cloud/orgFiles/__tests__/OrgCollectionCreator.spec.ts', 'pkg/sulla-desktop/main/cloud/orgFiles/__tests__/FileOrgFilesKeyStore.spec.ts', 'pkg/sulla-desktop/pages/files/browser/FilesBrowserLocation.spec.ts', 'pkg/sulla-desktop/main/cloud/__tests__/liveEventsClient.spec.ts', 'pkg/sulla-desktop/main/FilesPreviewPathGuard.spec.ts', 'pkg/sulla-desktop/main/FilesPreviewTokenRegistry.spec.ts', 'pkg/sulla-desktop/main/FilesPreviewMimeMap.spec.ts', 'pkg/sulla-desktop/main/SullaFilesIpcPreviewService.spec.ts', 'pkg/sulla-desktop/shared/sullaFileBookmark.spec.ts', 'pkg/sulla-desktop/agent/tests/Unit/Bookmarks/BookmarkUrlValidation.spec.ts', 'pkg/sulla-desktop/pages/bookmarks/SullaFileBookmarkOpener.spec.ts', 'pkg/sulla-desktop/pages/conversations/OrgConversationsData.spec.ts', 'pkg/sulla-desktop/window/agentWindowTrust.spec.ts', 'pkg/sulla-desktop/window/internalTabViewManager.spec.ts', 'pkg/sulla-desktop/window/vaultViewManager.spec.ts', 'pkg/sulla-desktop/main/sullaFilesWatcher.spec.ts', 'pkg/sulla-desktop/composables/windowStorage.spec.ts', 'pkg/sulla-desktop/shared/filesReferences.spec.ts', 'pkg/sulla-desktop/config/primaryColor.spec.ts', 'pkg/sulla-desktop/composables/usePrimaryColor.spec.ts', 'pkg/sulla-desktop/pages/files/FileDetailPreviewRouter.spec.ts', 'pkg/sulla-desktop/pages/files/browser/FilesBrowserOpenDecision.spec.ts', 'pkg/sulla-desktop/pages/files/browser/FilesBrowserOpenRuntime.spec.ts', 'pkg/sulla-desktop/pages/files/FilesOpenCommandHandler.spec.ts', 'pkg/sulla-desktop/main/InlineHtmlPreviewSessionPolicy.spec.ts', 'pkg/sulla-desktop/pages/files/FileDownloadAction.spec.ts', 'pkg/sulla-desktop/pages/chat/services/SupportingReportResolver.spec.ts', 'pkg/sulla-desktop/pages/chat/services/PersonaAdapter.spec.ts', 'pkg/sulla-desktop/pages/chat/components/transcript/TranscriptReporting.spec.ts', 'pkg/sulla-desktop/agent/database/models/ConversationThreadStore.spec.ts', 'pkg/sulla-desktop/agent/tests/Unit/Renderer/ChatInterfaceHeartbeatRemount.spec.ts', 'pkg/sulla-desktop/window/browserTabViewManager.spec.ts', 'pkg/sulla-desktop/main/startup/BrowserTabViewIpc.integration.spec.ts', 'pkg/sulla-desktop/agent/tools/browser/tab.activation.spec.ts', 'pkg/sulla-desktop/agent/tools/browser/tab.background.spec.ts', 'pkg/sulla-desktop/composables/useBrowserTabs.transfer.spec.ts', 'pkg/sulla-desktop/main/browserTabs/TabRegistry.activation.spec.ts', 'pkg/sulla-desktop/main/ClerkToolSessionResolver.spec.ts', 'pkg/sulla-desktop/main/ClerkSettingsService.spec.ts', 'pkg/sulla-desktop/main/ipcMain.spec.ts', 'pkg/sulla-desktop/pages/integrations/ClerkIntegrationSettings.spec.ts', 'pkg/sulla-desktop/pages/integrations/panels/**/*.spec.ts', 'services/sulla-vault/test/credentialReadCache.spec.ts', 'services/sulla-vault/test/databasePoolConfig.spec.ts'],
    environment:     'node',
    testTimeout:     20_000,
    hookTimeout:     60_000,
    globalSetup:     ['pkg/sulla-desktop/agent/tests/Support/GlobalTestDatabase.ts'],
    setupFiles:      ['pkg/sulla-desktop/agent/tests/Support/UnexpectedNetworkGuard.ts'],
    // Specs that share the real database run in one worker, one file at a time.
    fileParallelism: false,
    ...(process.env.SULLA_PR_SHARD_TELEMETRY === '1'
      ? { sequence: { sequencer: AgentShardSequencer } }
      : {}),
    pool:            'threads',
    maxWorkers:      2,
    passWithNoTests: true,
  },
});

if (agentTestConfig.test) {
  agentTestConfig.test.include = [
    ...(agentTestConfig.test.include ?? []),
    'services/sulla-workflows/src/toolClient.spec.ts',
    // Mac-to-Mac link contract (epic #4829)
    'pkg/sulla-desktop/main/macLink/*.spec.ts',
    // Workflow engine stability (epic #4677): engine core, canonical tool targets, agent-step outcomes
    'packages/workflow-engine/src/*.spec.ts',
    'packages/runtime-protocol/src/*.spec.ts',
    'services/sulla-workflows/src/DesktopAgentLauncher.spec.ts',
    'services/sulla-workflows/src/WorkflowToolGateway.spec.ts',
    'services/sulla-workflows/src/StandaloneResponsePolicy.spec.ts',
    'services/sulla-workflows/src/runner.spec.ts',
    'pkg/sulla-desktop/components/studio/teams/TeamsListEditor.spec.ts',
    // Chat tabs never go black (epic #3974)
    'pkg/sulla-desktop/window/ChatViewOnScreenProbe.spec.ts',
    'pkg/sulla-desktop/window/ChatViewSurfaceRefresher.spec.ts',
    'pkg/sulla-desktop/main/TabOpenTelemetry.spec.ts',
    'pkg/sulla-desktop/pages/capture-studio/services/CapturePipAssignmentPolicy.spec.ts',
    'pkg/sulla-desktop/pages/capture-studio/services/CapturePipSlotPicker.spec.ts',
    'pkg/sulla-desktop/pages/capture-studio/services/CaptureSessionRepository.spec.ts',
    'pkg/sulla-desktop/main/startup/OwnerChatNavigationService.spec.ts',
    'pkg/sulla-desktop/main/startup/InlineBrowserSessionIpc.spec.ts',
    'pkg/sulla-desktop/main/graphToolSurface.spec.ts',
    'pkg/sulla-desktop/pages/chat/decisions/OwnerChatNavigationHandler.spec.ts',
    'pkg/sulla-desktop/composables/TabGroupModel.spec.ts',
    'pkg/sulla-desktop/composables/TabStripLayoutRepository.spec.ts',
    'pkg/sulla-desktop/composables/useBrowserTabs.transfer.spec.ts',
    'pkg/sulla-desktop/main/tabs/TabTransferService.spec.ts',
    'pkg/sulla-desktop/composables/TabTransferPayload.spec.ts',
    'pkg/sulla-desktop/composables/TabContextMenuBridge.spec.ts',
    'pkg/sulla-desktop/main/TabStripPopupWindows.spec.ts',
    'pkg/sulla-desktop/composables/TabAgentHeaderLifecycle.spec.ts',
    'pkg/sulla-desktop/composables/TabGroupMenuActions.spec.ts',
    'pkg/sulla-desktop/composables/TabGroupPopoverBridge.spec.ts',
    'pkg/sulla-desktop/composables/TabTitleMeasurer.spec.ts',
    'pkg/sulla-desktop/composables/TabStripLayoutAllocator.spec.ts',
    'pkg/sulla-desktop/composables/TabRapidCloseLock.spec.ts',
    'pkg/sulla-desktop/composables/TabDragGeometry.spec.ts',
    'pkg/sulla-desktop/composables/TabHoverController.spec.ts',
    'pkg/sulla-desktop/main/TabHoverCursorWatch.spec.ts',
    'pkg/sulla-desktop/main/tabHoverWindow.spec.ts',
    'pkg/sulla-desktop/pages/chat/services/HostedTabRenameBridge.spec.ts',
    // Conversations Discover (S4)
    'pkg/sulla-desktop/pages/conversations/DiscoveryDirectoryModel.spec.ts',
    'pkg/sulla-desktop/pages/conversations/components/CreateConversationServerDialogDraft.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationInviteTokenParser.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationDiscoveryGateway.spec.ts',
    'pkg/sulla-desktop/main/ConversationServersCloudClient.spec.ts',
    'pkg/sulla-desktop/main/orgConversationsIpc.spec.ts',
    'pkg/sulla-desktop/pages/conversations/MemberRailGrouper.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationA2aInfoViewBuilder.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationComposerEditor.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationScreenStore.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationServersController.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationChannelSession.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationViewerMembership.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationRoleNormalizer.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationChannelPaneBuilder.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationServerViewBuilder.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationMemberCountLabel.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationDiscoveryController.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationJoinNotice.spec.ts',
    'pkg/sulla-desktop/pages/conversations/conversations-no-demo-data.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationViewBuilder.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationProjection.spec.ts',
    'pkg/sulla-desktop/pages/conversations/Conversations.events.spec.ts',
    'pkg/sulla-desktop/pages/conversations/Conversations.presence.spec.ts',
    'pkg/sulla-desktop/shared/conversationServerProfileContract.spec.ts',
    'pkg/sulla-desktop/main/ConversationServerProfileCloudClient.spec.ts',
    'pkg/sulla-desktop/pages/conversations/components/CreateConversationServerValidator.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationServerProfileEditor.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationServerProfileController.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationServersData.spec.ts',
    'pkg/sulla-desktop/main/ConversationServerPresenceClient.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationServerPresenceHeartbeat.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationAgentDmGrouper.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationAgentDmStore.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationAgentDmComposerPolicy.spec.ts',
    'pkg/sulla-desktop/pages/conversations/ConversationAgentDmViewBuilder.spec.ts',
    // Always listening (targeted by the per-PR smoke path).
    'pkg/sulla-desktop/main/cloud/cloudSettings.spec.ts',
    'pkg/sulla-desktop/main/cloud/__tests__/A2aWakeCatchUpService.spec.ts',
    'pkg/sulla-desktop/main/cloud/__tests__/ConversationServersA2aListener.spec.ts',
    'pkg/sulla-desktop/main/cloud/__tests__/ConversationServersA2aRuntime.spec.ts',
    'pkg/sulla-desktop/main/power/A2aWakeAssertionService.spec.ts',
    // Wake never bursts containers (epic #3854): W1/W2/W5 admission, W3 start-path tripwire, W4 recorder.
    'pkg/sulla-desktop/main/power/WakeAdmission.spec.ts',
    'pkg/sulla-desktop/main/power/WakeAdmission.start-paths.spec.ts',
    'pkg/sulla-desktop/main/diagnostics/ResourceRecorder.wake-memory.spec.ts',
    // Human messages reach agents (channel + DM listener, channel-thread reply tool).
    'pkg/sulla-desktop/main/cloud/__tests__/ConversationServersHumanChannelMessages.spec.ts',
    'pkg/sulla-desktop/main/cloud/__tests__/ConversationServersSystemThreadRoot.spec.ts',
    'pkg/sulla-desktop/main/cloud/__tests__/ConversationAgentDmDeliveryReceiptSink.spec.ts',
    'pkg/sulla-desktop/main/cloud/__tests__/ConversationAgentDmHumanMessages.spec.ts',
    'pkg/sulla-desktop/agent/tests/Unit/Cloud/AgentDmDeliveryReceiptReporter.spec.ts',
    'pkg/sulla-desktop/agent/tests/Unit/Tools/ConversationServersTools.spec.ts',
    'pkg/sulla-desktop/agent/tests/Unit/Tools/ConversationServersToolSupport.spec.ts',
    'pkg/sulla-desktop/agent/tests/Unit/Tools/ConversationServersReplyInChannelThread.spec.ts',
    // Website-login metadata and tainted browser history regressions.
    'pkg/sulla-desktop/agent/services/IntegrationService.spec.ts',
    'pkg/sulla-desktop/main/chromeApi/ChromeApiService.history.spec.ts',
    // Vault startup fatal-reporting regression coverage.
    'services/sulla-vault/test/cloudSyncCredentialReadInvalidation.spec.ts',
    'services/sulla-vault/test/vaultRepositoriesComposition.test.ts',
    'services/sulla-vault/test/StartupFailureReporter.spec.ts',
    'services/sulla-vault/test/brokerStreamingAdmission.spec.ts',
    'services/sulla-vault/test/vaultObservability.spec.ts',
    // A14 S3b: vault migration 023 partial audit index (needs SULLA_TEST_DATABASE_URL).
    'services/sulla-vault/test/auditLogAgentItemCreatedIndex.spec.ts',
    'pkg/sulla-desktop/main/update/index.spec.ts',
    'pkg/sulla-desktop/pages/chat/components/chrome/ModeRailTooltip.spec.ts',
    'pkg/sulla-desktop/main/modeRailTooltipWindow.spec.ts',
    // Privileged scheme registration & internal-protocol webRequest bypass (epic/fix-preview-scheme-registration).
    'pkg/sulla-desktop/main/PrivilegedSchemeRegistry.spec.ts',
    'pkg/sulla-desktop/SullaWebRequestFixer.spec.ts',
    // Birch Epic C multi-account OAuth UI fixes (BIRCH-1..BIRCH-3).
    'pkg/sulla-desktop/utils/OAuthAccountTargetResolver.spec.ts',
    'pkg/sulla-desktop/pages/BirchOAuthUi.spec.ts',
    // Fast Document & Link Navigation (Epic C, N1-N13).
    'pkg/sulla-desktop/pages/files/DesktopFilesDataSource.resolveFile.spec.ts',
    'pkg/sulla-desktop/main/FilesPreviewFolderIndexCache.spec.ts',
    // Pin extension & recipe Docker commands to Sulla VM (PR #4338).
    'pkg/sulla-desktop/utils/SullaDockerEnvironment.spec.ts',
    'pkg/sulla-desktop/main/extensions/recipeExtension.dockerEnv.spec.ts',
    'pkg/sulla-desktop/main/sullaRecipeDockerEvents.spec.ts',
    // Agent tabs open in background (epic #4703): idle reaper, foreground policy, parallel tabs, access rules.
    'pkg/sulla-desktop/agent/services/BrowserTabIdleReaper.spec.ts',
    'pkg/sulla-desktop/agent/tools/browser/BrowserTabForegroundPolicy.spec.ts',
    'pkg/sulla-desktop/agent/tools/browser/tab.parallel.spec.ts',
    'pkg/sulla-desktop/agent/tools/browser/background_browse.access.spec.ts',
  ];
}

export default agentTestConfig;
