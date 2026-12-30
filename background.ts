// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Portions Copyright SUSE LLC and the Rancher Desktop contributors, licensed under
// the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// Modifications Copyright (c) 2025-2026 Praxeic Inc, licensed under the
// GPL-2.0-or-later (LICENSE).
// "Sulla" is a trademark. See TRADEMARK.md.

// Install process write accounting before app imports can create startup files.
// eslint-disable-next-line import-x/order
import { resourceRecorderHolder } from '@pkg/main/diagnostics/installEarlyWriteMonitor';
// Keep the IPC guard before every module that can register a handler; the
// early filesystem monitor above does not register IPC channels.
// eslint-disable-next-line import-x/order
import '@pkg/main/ipcGuestGuard';
// Side effect: registers the pinned-TLS Files transport so agent-side Files calls resolve it in Desktop main. Keep it early.
import '@pkg/main/sullaFilesTls';
// Side effect: registers the first-run timeline as the trace sink agent and main code record through. Keep it early.
import '@pkg/main/firstRun/firstRunTrace';
// Side effect: hands tool calls the real approval inbox. Without it, base.ts refuses approval-gated tools.
import '@pkg/main/toolDecisionPortRegistration';
// Side effect: wires main-app Support Center bridges before any early startup code can mint a device ID.
import '@pkg/main/SupportMainAppWiring';

import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import util from 'util';

import Electron, { MessageBoxOptions } from 'electron';
import _ from 'lodash';
import semver from 'semver';

import { SullaSettingsModel } from './pkg/sulla-desktop/agent/database/models/SullaSettingsModel';
import { getServiceLifecycleManager } from './pkg/sulla-desktop/agent/services/ServiceLifecycleManager';

import { PRODUCTION_CLOUD_ORIGIN } from '@pkg/utils/cloudOrigin';
import { SullaWebRequestFixer, SullaWebRequestLogEvent } from '@pkg/SullaWebRequestFixer';
import { agentExecutionReadiness } from '@pkg/agent/services/AgentExecutionReadiness';
import { BackendError, FailureDetails, State } from '@pkg/backend/backend';
import K8sFactory from '@pkg/backend/factory';
import { getImageProcessor } from '@pkg/backend/images/imageFactory';
import { ImageProcessor } from '@pkg/backend/images/imageProcessor';
import { forceStopOwnedSullaRuntime, getOwnedRuntimePid } from '@pkg/backend/sullaRuntime/NativeRuntime';
import { isSullaRuntimeActive, suspendSullaRuntimeOnNextStop } from '@pkg/backend/sullaRuntime/state';
import { FatalCommandLineOptionError, LockedFieldError, updateFromCommandLine } from '@pkg/config/commandLineOptions';
import * as audioDriver from '@pkg/main/audio-driver/init';
import { getStartupProgressHub as getStartupProgressHubInstance } from '@pkg/main/startupProgressHub';
import * as threatProxy from '@pkg/main/threat-proxy';
import { registerCaptureStudioTracking } from '@pkg/main/captureStudioTracking';
import { registerMoreMenuIpc } from '@pkg/main/moreMenuWindow';
import { registerTabContextMenuIpc } from '@pkg/main/tabContextMenuWindow';
import { registerModeRailTooltipIpc } from '@pkg/main/modeRailTooltipWindow';
import { registerTeleprompterIpc } from '@pkg/main/teleprompterWindow';
import { CaptureStudioDisplayMediaPolicy } from '@pkg/main/CaptureStudioDisplayMediaPolicy';
import { PrivilegedSchemeRegistry } from '@pkg/main/PrivilegedSchemeRegistry';
import { markCaptureSessionRecoveryComplete, registerCaptureStudioRpc } from '@pkg/main/captureStudioRpc';
import { registerTeleprompterTrackingIpc } from '@pkg/main/teleprompterTracking';
import { agentWindowFromSender, isTrustedStartupSender } from '@pkg/window/agentWindowTrust';
import { BROWSER_SESSION_PARTITION } from '@pkg/main/browserTabs/browserSession';
import { AppStartupTelemetry } from '@pkg/main/startup/AppStartupTelemetry';
import { DesktopBuildIdentityStartupLogger } from '@pkg/main/startup/DesktopBuildIdentityStartupLogger';
import { ResourceRecorder } from '@pkg/main/diagnostics/ResourceRecorder';
import { getWakeAdmission } from '@pkg/main/power/WakeAdmissionRuntime';
import { GuestMemoryReader } from '@pkg/backend/sullaRuntime/GuestMemoryReader';
import { sullaRuntimeDirectory } from '@pkg/backend/sullaRuntime/artifacts';

import { Help } from '@pkg/config/help';
import * as settings from '@pkg/config/settings';
import * as settingsImpl from '@pkg/config/settingsImpl';
import { TransientSettings } from '@pkg/config/transientSettings';
import { IntegrationManager, getIntegrationManager } from '@pkg/integrations/integrationManager';
import { PathManagementStrategy, PathManager } from '@pkg/integrations/pathManager';
import { getPathManagerFor } from '@pkg/integrations/pathManagerImpl';
import { BackendState, CommandWorkerInterface, HttpCommandServer } from '@pkg/main/commandServer/httpCommandServer';
import SettingsValidator from '@pkg/main/commandServer/settingsValidator';
import { HttpCredentialHelperServer } from '@pkg/main/credentialServer/httpCredentialHelperServer';
import { DeploymentProfileError, readDeploymentProfiles } from '@pkg/main/deploymentProfiles';
import { ExtensionErrorCode, isExtensionError } from '@pkg/main/extensions';
import { FailureLifecycle } from '@pkg/main/failureLifecycle';
import { FIRST_RUN_LAST_STEP, getFirstRunState, readFirstRunStateFile, updateFirstRunState } from '@pkg/main/firstRun/firstRunState';
import { firstRunTrace } from '@pkg/main/firstRun/firstRunTrace';
import { startPendingCredentialFlush } from '@pkg/main/firstRun/pendingCredentials';
import { ImageEventHandler } from '@pkg/main/imageEvents';
import { IpcRegistrationGate } from '@pkg/main/ipcRegistrationGate';
import { getIpcMainProxy } from '@pkg/main/ipcMain';
import mainEvents from '@pkg/main/mainEvents';
import { completeRestart, isRestartRequested, restartKind, shouldHoldQuitForFirstRun } from '@pkg/main/restartCoordinator';
import { acquireSingleInstanceLock } from '@pkg/main/restartMarker';
import buildApplicationMenu, { sendAgentCommand } from '@pkg/main/mainmenu';
import setupNetworking from '@pkg/main/networking';
import { Snapshots } from '@pkg/main/snapshots/snapshots';
import { Snapshot, SnapshotDialog } from '@pkg/main/snapshots/types';
import { Tray } from '@pkg/main/tray';
import setupUpdate from '@pkg/main/update';
import { updateManager } from '@pkg/main/update/UpdateManager';
import { submitErrorReport } from '@pkg/main/errorReporter';
import { configureRemoteSupportRuntime, startRemoteSupport } from '@pkg/main/supportRemote';
import { installPing } from '@pkg/main/installPing';
import { hookSullaEnd, sullaEnd, onMainProxyLoad } from '@pkg/sulla';
import { initSecretaryModeStateIpc } from '@pkg/main/secretaryModeState';
import { initSullaEvents } from '@pkg/main/sullaEvents';
import { initChromeApiIpc } from '@pkg/main/chromeApi';
import { SullaDockerEnvironment } from '@pkg/utils/SullaDockerEnvironment';
import { spawnFile } from '@pkg/utils/childProcess';
import getCommandLineArgs from '@pkg/utils/commandLine';
import dockerDirManager from '@pkg/utils/dockerDirManager';
import { isDevEnv } from '@pkg/utils/environment';
import Logging, { clearLoggingDirectory, setLogLevel } from '@pkg/utils/logging';
import { fetchMacOsVersion, getMacOsVersion } from '@pkg/utils/osVersion';
import paths from '@pkg/utils/paths';
import { configureInstancePorts, InstanceEnvironmentConfigurator, isFirstRunTestInstance, requestedInstance, testAutopilotMode, TEST_INSTANCE_FLAG } from '@pkg/utils/instance';
import { protocolsRegistered, setupProtocolHandlers } from '@pkg/utils/protocols';
import { handleDeepLink, findDeepLinkInArgv } from '@pkg/main/deepLink';
import { executable } from '@pkg/utils/resources';
import { jsonStringifyWithWhiteSpace } from '@pkg/utils/stringify';
import { sullaLog } from '@pkg/utils/sullaLog';
import { RecursivePartial, RecursiveReadonly } from '@pkg/utils/typeUtils';
import { getVersion } from '@pkg/utils/version';
import { BuildIdentityDisplay } from '@pkg/utils/buildIdentity';
import * as window from '@pkg/window';
import { FirstRunCoordinator } from '@pkg/main/FirstRunCoordinator';
import { e2eTrace } from '@pkg/main/e2eTrace';

// https://www.electronjs.org/docs/latest/breaking-changes#changed-gtk-4-is-default-when-running-gnome
if (process.platform === 'linux') {
  Electron.app.commandLine.appendSwitch('gtk-version', '3');
}

// Browser tabs use WebContentsView (first-party context) — no iframe
// workarounds needed.  No Chromium feature flags to disable.

const requestedTestInstance = requestedInstance();
if (requestedTestInstance && !isFirstRunTestInstance()) {
  process.stderr.write(`[Instance] Refusing ${ requestedTestInstance }: isolated instances require SULLA_INSTANCE=firstrun-test and ${ TEST_INSTANCE_FLAG }\n`);
  process.exit(202);
}
configureInstancePorts();
new InstanceEnvironmentConfigurator().configureRuntimeDirectory();
const firstRunTestAutopilot = testAutopilotMode();

Electron.app.setPath('userData', path.join(paths.appHome, 'electron'));
Electron.app.setPath('cache', paths.cache);
Electron.app.setAppLogsPath(paths.logs);

// Set the app name for macOS menu bar (shows next to Apple icon)
Electron.app.setName(isFirstRunTestInstance() ? 'Sulla (first-run test)' : 'Sulla Desktop');

const console = Logging.background;

// Do an early check for debugging enabled via the environment variable so that
// we can turn on extra logging to troubleshoot startup issues.
if (settingsImpl.runInDebugMode(false)) {
  setLogLevel('debug');
}

if (!acquireSingleInstanceLock(Electron.app, Electron.app.getPath('userData'))) {
  process.exit(201);
}

// Register the `sulla://` custom URL scheme with the OS.
//
// On macOS and Windows this is primarily declared via Info.plist /
// registry entries written by electron-builder (see packaging/
// electron-builder.yml → protocols). Calling it at runtime covers
// Linux and dev builds where the installer step doesn't apply; it
// is a no-op when the scheme is already registered.
//
// MUST be called before 'will-finish-launching' / the first 'open-url'
// event can fire, otherwise cold-launch deep links on macOS are lost.
if (!isFirstRunTestInstance()) Electron.app.setAsDefaultProtocolClient('sulla');

// macOS: cold-launch deep links arrive via 'open-url' (NOT argv).
// Registering before app-ready is required to catch the earliest one.
Electron.app.on('open-url', (event, url) => {
  event.preventDefault();
  handleDeepLink(url);
});

clearLoggingDirectory();
new DesktopBuildIdentityStartupLogger(console, () => Electron.app.getVersion(), __SULLA_BUILD_COMMIT__, __SULLA_EXPECTED_VAULT_IMAGE__).log();

/** Holds the small recorder dependency until the backend is constructed below. */
class GuestMemoryReaderHolder {
  private reader: GuestMemoryReader | null = null;

  get(): GuestMemoryReader | null { return this.reader; }

  set(reader: GuestMemoryReader): void {
    if (this.reader) throw new Error('GuestMemoryReader is already bound');
    this.reader = reader;
  }
}

const guestMemoryReaderHolder = new GuestMemoryReaderHolder();
const resourceRecorder = new ResourceRecorder(
  Electron.app,
  Electron.powerMonitor,
  paths.logs,
  sullaRuntimeDirectory,
  () => Electron.app.getPath('userData'),
  paths.cache,
  Electron.webContents,
  getOwnedRuntimePid,
);
resourceRecorder.setGuestMemoryReaderGetter(() => guestMemoryReaderHolder.get());
resourceRecorderHolder.adoptRecorder(resourceRecorder);

const SNAPSHOT_OPERATION = 'Snapshot operation in progress';

const ipcMainProxy = getIpcMainProxy(console);
// Resolved at the end of this module, after the top-level
// `await onMainProxyLoad()` and every module-level handler below it.
// Startup waits on it before opening any window; see IpcRegistrationGate.
const mainIpcRegistration = new IpcRegistrationGate();
const MAIN_IPC_REGISTRATION_TIMEOUT_MS = 30_000;
/** One startup progress model for every window: backend tracker + service lifecycle. */
function getStartupProgressHub() {
  return getStartupProgressHubInstance(snapshot => window.send('startup-progress', snapshot));
}
const k8smanager = newK8sManager();
guestMemoryReaderHolder.set(new GuestMemoryReader({
  runtimeBinary: paths.sullaRuntime,
  backendState: () => k8smanager.state,
  runtimePid: getOwnedRuntimePid,
}));
configureRemoteSupportRuntime(k8smanager);
const firstRunCoordinator = new FirstRunCoordinator();

let cfg: settings.Settings;
let firstRunDialogComplete = false;
// Last backend start failure while the wizard is open. The wizard shows it
// with Try again instead of a native error window.
let firstRunBackendFailure: { message: string; detail?: string } | null = null;
// What failed, kept so the main window can show it with Retry if the user
// opens Sulla anyway from the wizard.
let firstRunBackendFailurePayload: unknown;
// The runtime's own plain reason for the last failed start (disk full, etc.).
let firstRunLastStartFailure: { reason: string; message: string } | undefined;
let gone = false; // when true indicates app is shutting down
let shuttingDown = false; // re-entrancy guard for before-quit handler
let backendStarted = false;
let launchedVmResources: { memoryInGB: number; numberCPUs: number } | undefined;
let imageEventHandler: ImageEventHandler | null = null;
let currentContainerEngine = settings.ContainerEngine.NONE;
let currentImageProcessor: ImageProcessor | null = null;
let pathManager: PathManager;
const integrationManager: IntegrationManager = getIntegrationManager();
let noModalDialogs = false;
// Indicates whether the UI should be locked, settings changes should be disallowed
// and possibly other things should be disallowed. As of the time of writing,
// set to true when a snapshot is being created or restored.
let deploymentProfiles: settings.DeploymentProfileType = { defaults: {}, locked: {} };

/**
 * pendingRestartContext is needed because with the CLI it's possible to change
 * the state of the system without using the UI.  This can push the system out
 * of sync, for example changing a setting that needs a VM restart.
 * Normally the code restarts the system when processing the SET command, but if
 * the backend is currently starting up or shutting down, we have to wait for it
 * to finish.  This module gets a `state-changed` event when that happens,
 * and if this flag is true, a new restart can be triggered.
 */
let pendingRestartContext: CommandWorkerInterface.CommandContext | undefined;

let httpCommandServer: HttpCommandServer | null = null;
const httpCredentialHelperServer = new HttpCredentialHelperServer();

if (process.platform === 'linux') {
  // On Linux, put Electron into a new process group so that we can more
  // reliably kill processes we spawn from extensions.
  import('posix-node').then(({ default: { setpgid } }) => {
    setpgid?.(0, 0);
  }).catch(ex => {
    console.error(`Ignoring error setting process group: ${ ex }`);
  });
}

// Schemes must be registered once before the app is ready (Electron overwrites earlier calls).
new PrivilegedSchemeRegistry(Electron.protocol).register();

process.on('unhandledRejection', (reason: any, promise: any) => {
  if (reason?.code === '57P01') {
    console.warn('[Unhandled] Ignored Postgres admin termination');
    return;
  }
  console.error('UnhandledRejectionWarning:', reason);
  const err = reason instanceof Error ? reason : new Error(String(reason));

  submitErrorReport({
    error_type:    err.name || 'unhandledRejection',
    error_message: err.message,
    stack_trace:   err.stack || '',
    user_context:  'unhandledRejection in main process (background.ts)',
  }).catch(() => {});
});

process.on('uncaughtException', (err: Error) => {
  console.error('UncaughtException:', err);
  submitErrorReport({
    error_type:    err.name || 'uncaughtException',
    error_message: err.message,
    stack_trace:   err.stack || '',
    user_context:  'uncaughtException in main process (background.ts)',
  }).catch(() => {});
});

Electron.app.on('second-instance', async(_event, argv) => {
  await protocolsRegistered;
  console.warn('A second instance was started');
  if (firstRunDialogComplete) {
    window.openMain();
  } else {
    firstRunTrace('wizard', 'second launch; bringing the wizard back', { shown: window.showFirstRunWindow() });
  }

  // Linux/Windows deliver sulla:// URLs by appending them to the
  // secondary process's argv. macOS never arrives here with a URL —
  // it uses the 'open-url' event registered above.
  const deepLink = findDeepLinkInArgv(argv);
  if (deepLink) {
    handleDeepLink(deepLink);
  }
});

// takes care of any propagation of settings we want to do
// when settings change
mainEvents.on('settings-update', async(newSettings) => {
  // Do NOT log the settings object itself: it embeds credentials
  // (remoteApiKey, sullaPassword, sullaN8nEncryptionKey, ...) and multi-KB
  // prompt strings — one full dump per update was both a plaintext secret
  // leak into background.log and the single largest source of log bloat.
  console.log(`mainEvents settings-update: version=${ newSettings.version } (${ JSON.stringify(newSettings).length } bytes)`);
  const runInDebugMode = settingsImpl.runInDebugMode(newSettings.application.debug);

  if (runInDebugMode) {
    setLogLevel('debug');
  } else {
    setLogLevel('info');
  }
  k8smanager.debug = runInDebugMode;

  if (gone) {
    console.debug('Suppressing settings-update because app is quitting');

    return;
  }

  await setPathManager(newSettings.application.pathManagementStrategy);
  await pathManager.enforce();

  if (!isDevEnv) {
    Electron.app.setLoginItemSettings({ openAtLogin: newSettings.application.autoStart });
  }

  if (newSettings.application.hideNotificationIcon) {
    Tray.getInstance(cfg).hide();
  } else {
    if (firstRunDialogComplete) {
      Tray.getInstance(cfg).show();
    }
    mainEvents.emit('k8s-check-state', k8smanager);
  }

  window.send('preferences/changed');
});

mainEvents.handle('settings-fetch', () => {
  return Promise.resolve(cfg);
});

// /////////////////////////////////////////////////////////////////////////////
// SULLA DESKTOP - START
// Commands to shut down database connections
// /////////////////////////////////////////////////////////////////////////////

hookSullaEnd(Electron, mainEvents, window);

// ── FirstRunCoordinator setup ───────────────────────────────────────────
// Declare conditions and register steps for the first-run flow.
// The coordinator ensures deploy and window-close only fire when all
// required conditions are met, regardless of ordering.

firstRunCoordinator.addCondition('backendBooted');
firstRunCoordinator.addCondition('aiRuntimeReady');
firstRunCoordinator.addCondition('credentialsSet');
firstRunCoordinator.addCondition('deployCompleted');
firstRunCoordinator.addCondition('wizardFinished');
// The user signed in to their AI provider (Claude, ChatGPT or Grok). This is
// informational only: "I'll do this later" and the API-key choice finish
// setup without it, and the main window offers the connection afterwards.
firstRunCoordinator.addCondition('aiConnected');
// First-run secrets stay in main-process memory. This condition means the
// handoff is ready; vault persistence starts only after the wizard closes.
firstRunCoordinator.addCondition('credentialsSaved');
let firstRunAiSignInReady = false;

firstRunCoordinator.registerStep(
  'mockDeploy',
  ['backendBooted'],
  async() => {
    // The Sulla runtime backend signals deployCompleted itself through
    // 'sulla-managed-services-ready'. Backends without that lifecycle hook
    // (the mock backend used for tests) have nothing to deploy.
    if ((k8smanager as any).managesSullaServices) return;
    await firstRunCoordinator.setCondition('deployCompleted');
  },
);

firstRunCoordinator.registerStep(
  'aiSignInReady',
  ['aiRuntimeReady'],
  async() => {
    // OAuth handlers persist tokens through IntegrationService, which needs
    // migrations to have run. initialize() is idempotent.
    try {
      const { getDatabaseManager } = await import('@pkg/agent/database/DatabaseManager');

      await getDatabaseManager().initialize();
    } catch (err) {
      console.warn('[FirstRunCoordinator] Database not ready for AI sign-in:', err);
    }
    firstRunAiSignInReady = true;
    const firstRunWindow = window.getWindow('first-run');

    if (firstRunWindow && !firstRunWindow.isDestroyed()) {
      firstRunWindow.webContents.send('first-run-ai:ready');
    }
  },
);

firstRunCoordinator.registerStep(
  'closeFirstRunWindow',
  ['deployCompleted', 'wizardFinished', 'credentialsSaved'],
  () => {
    if (shuttingDown || gone) {
      firstRunTrace('wizard', 'ready to close, but the app is quitting; not opening main');

      return;
    }
    console.log('[FirstRunCoordinator] Closing first-run window and opening main');
    firstRunTrace('wizard', 'closing the wizard and opening main (deploy done, wizard finished, sign-ins held for post-setup persistence)');
    const firstRunWindow = window.getWindow('first-run');

    if (firstRunWindow && !firstRunWindow.isDestroyed()) {
      firstRunWindow.setClosable(true);
      // This is the coordinator's intentional completion close; destroy()
      // bypasses the unfinished-setup confirmation installed by the window.
      firstRunWindow.destroy();
    }
    updateFirstRunState({ credentialsSaved: true });
    window.openMain();
    void import('@pkg/main/sullaCloudAuth').then(({ signalSullaCloudStartupRestore }) => signalSullaCloudStartupRestore());
  },
);

// Backend boot event from the Sulla runtime backend
mainEvents.on('first-run-backend-booted', async() => {
  console.log('[FirstRunCoordinator] first-run-backend-booted event received');
  try {
    const { beginGuestCliBackendStart } = await import('@pkg/backend/guestClis');
    beginGuestCliBackendStart();
  } catch (error) {
    console.warn('[guestClis] Could not reset the backend-start warm-up guard:', error instanceof Error ? error.message : String(error));
  }
  await firstRunCoordinator.setCondition('backendBooted');
});

// Postgres is the first managed dependency AI OAuth persistence needs. This
// deliberately arrives before the remainder of the container fleet is ready.
mainEvents.on('first-run-ai-runtime-ready', async() => {
  console.log('[FirstRunCoordinator] first-run-ai-runtime-ready; aiRuntimeReady=true');
  // Install provider CLIs once per backend start and retire approvals superseded by the image default.
  void Promise.all([import('@pkg/backend/guestClis'), import('@pkg/backend/providerCliUpdates')]).then(([guestClis, providerCliUpdates]) => {
    if (guestClis.prepareGuestClis()) return providerCliUpdates.clearStaleApprovedProviderCliSelections();
  }).catch(error => {
    console.warn('[guestClis] Startup CLI preparation failed:', error instanceof Error ? error.message : String(error));
  });
  await firstRunCoordinator.setCondition('aiRuntimeReady');
});

mainEvents.on('sulla-managed-services-ready', async() => {
  console.log('[FirstRunCoordinator] sulla-managed-services-ready');
  if (firstRunBackendFailure) {
    firstRunTrace('wizard', 'services ready after a failure; clearing the banner');
    // A later attempt worked: clear the wizard's failure banner.
    firstRunBackendFailure = null;
    firstRunBackendFailurePayload = undefined;
    window.getWindow('first-run')?.webContents.send('first-run:backend-failed', null);
  }
  await firstRunCoordinator.setCondition('deployCompleted');
});

// Chat ready means setup is done for the user: close the setup window and
// open the chat now. The remaining background services finish on their own.
mainEvents.on('first-run-chat-ready', async() => {
  if (firstRunCoordinator.isConditionMet('deployCompleted')) return;
  firstRunTrace('wizard', 'chat is ready; not waiting on the other services before closing');
  await firstRunCoordinator.setCondition('deployCompleted');
});

// The runtime reports a failed start in plain words. Some failures (a
// non-fatal BackendError) never reach handleFailure, so show them here too.
mainEvents.on('sulla-backend-start-failed', (failure) => {
  // Keep the specific disk-space reason over the generic "engine stopped"
  // that the same failed start reports right after it.
  if (failure.reason === 'disk-space' || firstRunLastStartFailure?.reason !== 'disk-space') {
    firstRunLastStartFailure = failure;
  }
  showFirstRunBackendFailure(new Error(failure.message), failure.message);
});

// A failed start must not leave the boot screen up: open the app degraded.
mainEvents.on('sulla-managed-services-failed', async() => {
  console.error('[FirstRunCoordinator] sulla-managed-services-failed');
  await firstRunCoordinator.setCondition('deployCompleted');
});

/** Resolve the project root without relying on process.cwd() which throws
 *  ENOENT when the working directory has been removed (e.g. nightly reinstall). */
function getSullaProjectDir(): string {
  if (process.env.SULLA_PROJECT_DIR) {
    return process.env.SULLA_PROJECT_DIR;
  }
  try {
    const cwd = process.cwd();

    // In packaged apps, cwd is '/' — not a usable project dir
    if (cwd !== '/') {
      return cwd;
    }
  } catch { /* fall through */ }
  return path.join(Electron.app.getPath('home'), 'sulla');
}

const SULLA_WEB_REQUEST_LOG_DIR = path.join(getSullaProjectDir(), 'logs');
const SULLA_WEB_REQUEST_LOG_FILE = path.join(SULLA_WEB_REQUEST_LOG_DIR, 'background-web-requests.log');

function writeSullaWebRequestEvent(event: SullaWebRequestLogEvent): void {
  try {
    let payloadText = '{}';
    try {
      payloadText = JSON.stringify(event.payload ?? {}, null, 2);
    } catch {
      payloadText = String(event.payload);
    }

    fs.mkdirSync(SULLA_WEB_REQUEST_LOG_DIR, { recursive: true });
    fs.appendFileSync(SULLA_WEB_REQUEST_LOG_FILE, [
      '---',
      `timestamp: ${ new Date().toISOString() }`,
      `direction: ${ event.direction }`,
      `method: ${ event.method || 'unknown' }`,
      `statusCode: ${ typeof event.statusCode === 'number' ? event.statusCode : 'n/a' }`,
      `resourceType: ${ event.resourceType || 'unknown' }`,
      `url: ${ event.url || 'unknown' }`,
      'payload:',
      payloadText,
      '',
    ].join('\n') + '\n', { encoding: 'utf-8' });

    console.log('[SullaWebRequest]', {
      timestamp:    new Date().toISOString(),
      direction:    event.direction,
      method:       event.method || 'unknown',
      statusCode:   typeof event.statusCode === 'number' ? event.statusCode : 'n/a',
      resourceType: event.resourceType || 'unknown',
      url:          event.url || 'unknown',
      payload:      event.payload ?? {},
    });
  } catch (error) {
    console.error('[SullaWebRequestLogger] Failed to write event:', error);
  }
}

Electron.app.whenReady().then(() => {
  // Install the shared launch gate's power hooks independently of recorder
  // sampling so guest cache invalidation still runs when recording is disabled.
  getWakeAdmission();
  resourceRecorder.start();
  startRemoteSupport();
  if (isFirstRunTestInstance()) Electron.app.dock?.setBadge('TEST');
  const session = Electron.session.defaultSession;

  const fixer = new SullaWebRequestFixer(writeSullaWebRequestEvent);
  fixer.attachToSession(session);

  // Grant microphone and screen-capture permissions for audio capture.
  // setPermissionCheckHandler is needed because getDisplayMedia() triggers a
  // synchronous permission *check* before it fires the async request handler.
  // Without this, getDisplayMedia() fails with "Permission denied".
  session.setPermissionCheckHandler(() => true);

  session.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(true);
  });

  // Allow getDisplayMedia() in renderer for system audio capture (multi-channel meetings).
  // Without this handler, getDisplayMedia() silently fails in Electron.
  new CaptureStudioDisplayMediaPolicy(Electron.desktopCapturer).register(session);
});

/// /////////////////////////////////////////////////////////////////////////////
// SULLA DESKTOP - END
/// /////////////////////////////////////////////////////////////////////////////

Electron.app.whenReady().then(async() => {
  e2eTrace.write('app ready; starting main startup');
  // Interrupted captures are local main-process state. Recover them before
  // any window can start recording; this must not wait for the VM or vault.
  try {
    const { CaptureSessionRecovery } = await import('@pkg/pages/capture-studio/services/CaptureSessionRepository');
    const recovered = new CaptureSessionRecovery(path.join(paths.sullaHome, 'captures')).recover();
    if (recovered) console.log(`[Capture Studio] recovered ${ recovered } interrupted session(s)`);
  } catch (error) {
    console.warn('[Capture Studio] interrupted session recovery failed:', error);
  } finally {
    markCaptureSessionRecoveryComplete();
  }
  try {
    const commandLineArgs = getCommandLineArgs();

    // Normally `noModalDialogs` is set when we call `updateFromCommandLine(.., commandLineArgs)`
    // But if there's an error either in that function, or before, we'll need to know if we should
    // display the error in a modal-dialog or not. So check the current command-line arguments for that.
    //
    // It's very unlikely that a string option is set to this exact string though.
    // `--images.namespace --no-modal-dialogs`
    // is syntactically correct, but unlikely (because why would someone create a
    // containerd namespace called "--no-modal-dialogs"?
    noModalDialogs = commandLineArgs.includes('--no-modal-dialogs');
    setupProtocolHandlers();

    // Gatekeeper App Translocation runs the app from a randomized read-only
    // mount, which breaks the VM's host shares and resource lookups
    // with opaque errors. Bail out with instructions before any
    // backend work starts.
    if (await checkForAppTranslocation()) {
      return;
    }

    // Linux/Windows cold-launch: the sulla:// URL the user clicked is
    // appended to our own process.argv. macOS delivers it through the
    // 'open-url' event registered earlier, so this is a no-op there.
    const coldLaunchDeepLink = findDeepLinkInArgv(process.argv);
    if (coldLaunchDeepLink) {
      handleDeepLink(coldLaunchDeepLink);
    }

    // make sure we have the macOS version cached before calling getMacOsVersion()
    if (os.platform() === 'darwin') {
      await fetchMacOsVersion(console);
    }

    // Needs to happen before any file is written; otherwise, that file
    // could be owned by root, which will lead to future problems.
    if (['linux', 'darwin'].includes(os.platform())) {
      await checkForRootPrivs();
    }
    // Check for required OS versions and features
    await checkPrerequisites();

    await setupNetworking();

    try {
      deploymentProfiles = await readDeploymentProfiles();
    } catch (ex: any) {
      if (ex instanceof DeploymentProfileError) {
        await handleFailure(ex);
      } else {
        console.log(`Got an unexpected deployment profile error ${ ex }`, ex);
      }

      throw ex;
    }
    try {
      cfg = settingsImpl.load(deploymentProfiles);
      settingsImpl.updateLockedFields(deploymentProfiles.locked);
    } catch (err: any) {
      const titlePart = err.name || 'Failed to load settings';
      const message = err.message || err.toString();

      showErrorDialog(titlePart, message, true);

      // showErrorDialog doesn't exit immediately; avoid running the rest of the function
      return;
    }
    try {
      // The profile loader did rudimentary type-validation on profiles, but the validator checks for things
      // like invalid strings for application.pathManagementStrategy.
      validateEarlySettings(settings.defaultSettings, deploymentProfiles.defaults, {});
      validateEarlySettings(settings.defaultSettings, deploymentProfiles.locked, {});

      if (commandLineArgs.length) {
        cfg = updateFromCommandLine(cfg, settingsImpl.getLockedSettings(), commandLineArgs);
        k8smanager.noModalDialogs = noModalDialogs = TransientSettings.value.noModalDialogs;
      }
    } catch (err: any) {
      noModalDialogs = TransientSettings.value.noModalDialogs;
      if (err instanceof LockedFieldError || err instanceof DeploymentProfileError || err instanceof FatalCommandLineOptionError) {
        handleFailure(err).catch((err2: any) => {
          console.log('Internal error trying to show a failure dialog: ', err2);
          process.exit(2);
        });

        // Avoid running the rest of the `whenReady` handler after calling this handleFailure -- shutdown is imminent
        return;
      } else if (!noModalDialogs) {
        showErrorDialog('Invalid command-line arguments', err.message, false);
      }
      console.log(`Failed to update command from argument ${ commandLineArgs.join(', ') }`, err);
    }

    installPing.start();

    httpCommandServer = new HttpCommandServer(new BackgroundCommandWorker());
    await httpCommandServer.init();
    await httpCredentialHelperServer.init();

    // Register Sulla IPC handlers before the UI opens so renderers
    // never invoke a handler that hasn't been registered yet.
    startPendingCredentialFlush();
    initSullaEvents();
    initSecretaryModeStateIpc();
    initChromeApiIpc();

    // Start the capability-token-based secrets HTTP server for runtime
    // containers (reachable from the VM at host.sulla.internal:30121).
    try {
      const { startSullaSecretsServer } = await import('@pkg/main/sullaSecretsServer');
      await startSullaSecretsServer();
    } catch (err) {
      console.warn('[Sulla] Failed to start secrets server:', err);
    }

    // Register the live Twilio voice bridge service (stays idle until explicitly started).
    try {
      const { TwilioVoiceBridgeBootstrap, TwilioVoiceTokenRedactor } = await import('@pkg/main/voice/twilio');
      const voiceLogger = new TwilioVoiceTokenRedactor().wrapLogger({
        debug: (message, meta) => (meta ? console.debug(message, meta) : console.debug(message)),
        info:  (message, meta) => (meta ? console.info(message, meta) : console.info(message)),
        warn:  (message, meta) => (meta ? console.warn(message, meta) : console.warn(message)),
        error: (message, meta) => (meta ? console.error(message, meta) : console.error(message)),
      });
      TwilioVoiceBridgeBootstrap.install({ logger: voiceLogger });
    } catch (err) {
      console.warn('[Sulla] Failed to install Twilio voice bridge:', err);
    }

    // Install secrets are machine credentials, not wizard input. Generate them
    // before boot so the VM and managed services can start alongside onboarding.
    await ensureFirstLaunchInstallSecrets();
    // This handler can run while the module is still suspended on
    // `await onMainProxyLoad()`; don't open a window whose renderer would
    // invoke handlers that don't exist yet.
    const ipcRegistration = await mainIpcRegistration.wait(MAIN_IPC_REGISTRATION_TIMEOUT_MS);

    if (ipcRegistration.state !== 'registered') {
      console.error(`[Startup] Opening the UI before every IPC handler is registered (${ ipcRegistration.state })`,
        ipcRegistration.state === 'failed' ? ipcRegistration.error : '');
    }
    e2eTrace.write(`opening UI (ipc ${ ipcRegistration.state })`);
    await initUI();
    await checkForBackendLock();
    await setPathManager(cfg.application.pathManagementStrategy);
    await integrationManager.enforce();

    mainEvents.emit('settings-update', cfg);

    // Set up the updater; we may need to quit the app if an update is already
    // queued. Initialize UpdateManager first so it can bridge the state events
    // to the new centralized IPC surface (and auto-open the Updates window
    // when a background download completes).
    updateManager.initialize(cfg.application.updater.enabled);
    if (await setupUpdate(cfg.application.updater.enabled)) {
      gone = true;
      // The update code will trigger a restart; don't do it here, as it may not
      // be ready yet.
      console.log('Will apply update; skipping startup.');

      return;
    }

    try {
      await dockerDirManager.ensureCredHelperConfigured();
    } catch (ex: any) {
      const errorTitle = 'Error configuring credential helper';

      console.error(`${ errorTitle }:`, ex);

      const title = ex.title ?? errorTitle;
      const message = ex.message ?? ex.toString();

      showErrorDialog(title, message, true);
    }


    if (firstRunWaitsForWelcome()) {
      // Fresh install: Welcome checks memory, CPUs and disk and lets the user
      // pick the VM size. Start nothing until it passes ('start-backend'), so
      // a too-small Mac never gets a VM and the first boot uses the chosen size.
      console.log('[FirstRun] Fresh install; the workspace starts after Welcome');
      firstRunTrace('wizard', 'fresh install: waiting for Welcome before starting the workspace');
      const firstRunWindow = window.getWindow('first-run') as (Electron.BrowserWindow & { firstRunWindowLoaded?: boolean }) | null;

      if (firstRunWindow && !firstRunWindow.isDestroyed()) {
        const firstRunContents = firstRunWindow.webContents;
        const emitWelcomeLoaded = () => mainEvents.emit('first-run-awaiting-welcome');

        if (firstRunWindow.firstRunWindowLoaded) {
          emitWelcomeLoaded();
        } else if (firstRunContents.isLoadingMainFrame()) {
          firstRunContents.once('did-finish-load', emitWelcomeLoaded);
        }
      }
    } else {
      console.log(`[startup-perf] calling startBackend at ${ Date.now() }`);
      let backendT = Date.now();

      await startBackend();
      console.log(`[startup-perf] first startBackend: ${ Date.now() - backendT }ms`);

      if (!backendStarted) {
        backendT = Date.now();
        await startBackend();
        console.log(`[startup-perf] second startBackend: ${ Date.now() - backendT }ms`);
        backendStarted = true;
      }
    }

    await SullaSettingsModel.set('firstRunSullaNetworking', false, 'boolean');
  } catch (ex: any) {
    console.error(`Error starting up: ${ ex }`, ex.stack);
    e2eTrace.write(`startup failed: ${ ex?.stack || ex }`);
    gone = true;
    Electron.app.quit();
  }
});

async function setPathManager(newStrategy: PathManagementStrategy) {
  if (pathManager) {
    if (pathManager.strategy === newStrategy) {
      return;
    }
    await pathManager.remove();
  }
  pathManager = getPathManagerFor(newStrategy);
}

/**
 * Reads the 'backend.lock' file and returns its contents if it exists.
 * Returns null if the file doesn't exist.
 */
async function readBackendLockFile(): Promise<{ action: string } | null> {
  try {
    const fileContents = await fs.promises.readFile(
      path.join(paths.appHome, 'backend.lock'),
      'utf-8',
    );

    return JSON.parse(fileContents);
  } catch (ex: any) {
    if (ex.code === 'ENOENT') {
      return null;
    } else {
      throw ex;
    }
  }
}

/**
 * Emits the 'backend-locked-update' event.
 */
function updateBackendLockState(backendIsLocked: string, action?: string): void {
  mainEvents.emit('backend-locked-update', backendIsLocked, action);
}

/**
 * Checks for the existence of the 'backend.lock' file and emits the
 * 'backend-locked-update' event to notify listeners about the current lock
 * status.
 */
async function doesBackendLockExist(): Promise<boolean> {
  let backendIsLocked = '';

  const lockFileContents = await readBackendLockFile();

  if (lockFileContents !== null) {
    backendIsLocked = SNAPSHOT_OPERATION;
    updateBackendLockState(backendIsLocked, lockFileContents.action);
  } else {
    backendIsLocked = '';
    updateBackendLockState(backendIsLocked);
  }

  return !!backendIsLocked;
}

/**
 * Blocks execution until the 'backend.lock' file is no longer present.
 */
async function checkForBackendLock() {
  // Perform an initial check for a lock file
  if (!await doesBackendLockExist()) {
    return;
  }

  const startTime = Date.now();

  // Check every second if a lock file exists
  while (await doesBackendLockExist()) {
    // Notify when a lock file has existed for more than 5 minutes
    if (Date.now() - startTime >= 300_000) {
      mainEvents.emit(
        'dialog-info',
        {
          dialog:  'SnapshotsDialog',
          infoKey: 'snapshots.info.lock.info',
        },
      );
    }
    await util.promisify(setTimeout)(1_000);
  }
}

async function initUI() {
  // Registered before any window opens so a renderer never invokes a missing handler.
  try {
    registerModeRailTooltipIpc();
  } catch (err) {
    console.error('[Mode Rail Tooltip] Failed to register:', err);
  }

  // Initialize audio-driver subsystem (mic + speaker capture, gateway streaming)
  // Registers IPC handlers in the main process — no window reference needed.
  try {
    audioDriver.initialize();
    console.log('[Audio Driver] Initialized');
    registerCaptureStudioTracking();
    registerCaptureStudioRpc();
    registerTeleprompterIpc();
    registerTeleprompterTrackingIpc();
    registerTabContextMenuIpc();
    registerMoreMenuIpc();
    console.log('[Capture Studio] Tracking + RPC + Teleprompter + TabContextMenu + MoreMenu IPC registered');
  } catch (err) {
    console.error('[Audio Driver] Failed to initialize:', err);
  }

  // Initialize threat-proxy subsystem (URL filtering + prompt-injection scanning
  // of agent web traffic by the sulla_threat_proxy container). Host side owns
  // settings + URLhaus blocklist refresh; the backend delivers them to the guest.
  try {
    threatProxy.initialize();
    console.log('[Threat Proxy] Initialized');
  } catch (err) {
    console.error('[Threat Proxy] Failed to initialize:', err);
  }

  // Opening onboarding must not serialize the rest of app startup. In
  // particular, backend boot continues while the user works through the wizard.
  void doFirstRunDialog().then(() => {
    // Closing the wizard while a quit is in progress must not open main.
    if (gone || shuttingDown) return;
    if (!cfg.application.startInBackground) window.openMain();
    // Opened anyway after a failed start: show what failed with Retry, now
    // over the main window instead of the wizard.
    if (firstRunBackendFailure) {
      const failure = firstRunBackendFailure;

      firstRunBackendFailure = null;
      firstRunTrace('wizard', 'wizard closed with the workspace failed; showing the error with Retry in main');
      handleFailure(firstRunBackendFailurePayload ?? new Error(failure.detail || failure.message)).catch((err: any) => {
        console.error('[FirstRun] Could not show the workspace failure in main:', err);
      });
      firstRunBackendFailurePayload = undefined;
    }
  }).catch((error) => {
    console.error('[FirstRun] Could not open onboarding:', error);
    e2eTrace.write(`first-run dialog failed: ${ error?.stack || error }`);
  });

  buildApplicationMenu();

  Electron.app.setAboutPanelOptions({
    // also needs to be updated in electron-builder.yml
    copyright:          'Copyright © 2025-2026 Praxeic Inc',
    applicationName:    `${ Electron.app.name } by Praxeic`,
    applicationVersion: `Version ${ new BuildIdentityDisplay().withVersion(await getVersion()) }`,
    iconPath:           path.join(paths.resources, 'icons', 'sulla-app-icon.png'),
  });

  if (!cfg.application.hideNotificationIcon) {
    Tray.getInstance(cfg).show();
  }

  if (cfg.application.startInBackground && Electron.app.dock) {
    Electron.app.dock.hide();
  }
}

/** Persist fresh-install machine credentials before the runtime consumes them. */
async function ensureFirstLaunchInstallSecrets(): Promise<void> {
  if (!settingsImpl.firstRunDialogNeeded()) return;

  // Match the welcome screen's recommendation before it mounts. The renderer
  // persists this same value; keeping it in main means the first VM boot uses it.
  const isolatedTestMemory = isFirstRunTestInstance() ? Number(process.env.SULLA_TEST_VM_MEMORY_GB) : NaN;
  if (Number.isFinite(isolatedTestMemory) && isolatedTestMemory >= 5) {
    cfg.virtualMachine.memoryInGB = Math.floor(isolatedTestMemory);
  } else if (cfg.virtualMachine.memoryInGB < 5) {
    cfg.virtualMachine.memoryInGB = Math.min(Math.max(5, Math.floor(Math.ceil(os.totalmem() / 2 ** 30) / 2)), 16);
  }
  if (cfg.virtualMachine.numberCPUs < 3) {
    cfg.virtualMachine.numberCPUs = Math.min(Math.max(3, Math.floor(os.cpus().length / 2)), 8);
  }

  const ensure = async(key: string, create: () => string) => {
    const existing = await SullaSettingsModel.get(key);

    if (typeof existing === 'string' && existing.length > 0) return;
    await SullaSettingsModel.set(key, create(), 'string');
    console.log(`[FirstRun] Generated install secret: ${ key }`);
  };

  // The service secret (sullaServicePassword) is not generated here: only the
  // runtime can tell a fresh install from one whose database already holds it,
  // so ServiceSecretProvider resolves it when compose is first generated.
  await ensure('sullaN8nEncryptionKey', () => SullaSettingsModel.generateEncryptionKey());
  await ensure('sullaApiToken', () => SullaSettingsModel.generateEncryptionKey(48));
}

/**
 * Whether launch must leave the backend stopped until Welcome passes: the
 * wizard is open on Welcome and setup never got past it. doFirstRunDialog has
 * already settled the state file (initUI runs it first).
 */
function firstRunWaitsForWelcome(): boolean {
  if (noModalDialogs) return false;
  // E2E runs without a real backend start from the wizard ('start-backend').
  if (!(Electron.app?.isPackaged ?? true) && process.env.SULLA_E2E === '1') return false;
  const state = getFirstRunState();

  return state.onboardingComplete !== true && state.step === 0;
}

async function doFirstRunDialog() {
  const { state, status } = readFirstRunStateFile();
  let { onboardingComplete } = state;

  firstRunTrace('wizard', 'launch: read first-run state', {
    file: status, step: state.step, onboardingComplete, signInsSaved: state.credentialsSaved,
  });

  if (status === 'missing') {
    // No state file: either a brand-new install or one that finished before
    // first-run-state.json existed. Only a vault that was actually created,
    // or the legacy "credentials saved" flag, proves the latter. settings.json
    // and the per-boot vault identity/control files do not.
    const vaultCreated = firstRunVaultExists();
    let credentialsWereSaved = false;

    try {
      const fallback = JSON.parse(fs.readFileSync(path.join(Electron.app.getPath('userData'), 'sulla-settings-fallback.json'), 'utf8'));

      credentialsWereSaved = fallback?.firstRunCredentialsNeeded === false || fallback?.firstRunCredentialsNeeded === 'false';
    } catch (err: any) {
      if (err?.code !== 'ENOENT') console.warn('[FirstRun] Could not inspect legacy first-run settings:', err);
    }

    firstRunTrace('wizard', 'no state file; checking for a finished older install', { vaultCreated, legacySignInsSaved: credentialsWereSaved });
    if (vaultCreated || credentialsWereSaved) {
      onboardingComplete = true;
      updateFirstRunState({ onboardingComplete: true });
      console.log('[FirstRun] Migrated an existing install to onboardingComplete=true');
    } else {
      // From here on "setup in progress" lives in the state file, written
      // before the backend boots, so a relaunch resumes the wizard.
      updateFirstRunState({ onboardingComplete: false, step: 0 });
    }
  } else if (status === 'corrupt') {
    // An unreadable file never counts as finished. Setup runs again.
    firstRunTrace('wizard', 'state file was unreadable; moved aside and running setup again');
    onboardingComplete = false;
    updateFirstRunState({ onboardingComplete: false, step: 0 });
  }

  // Setup reached Finishing, but the Cloud sign-in it held in memory never
  // reached the vault before the app quit. Reopen the wizard at Account, which
  // asks for the password again, instead of opening an app with no account.
  if (onboardingComplete && state.credentialsSaved === false) {
    console.log('[FirstRun] Setup finished before its sign-in was saved; asking for the password again');
    firstRunTrace('wizard', 'last run quit before sign-ins reached the vault; reopening at Account');
    onboardingComplete = false;
    updateFirstRunState({ onboardingComplete: false, step: 1 });
  }

  const needsFirstRun = !noModalDialogs && onboardingComplete !== true;

  e2eTrace.write(`first-run dialog needed=${ needsFirstRun }`);
  firstRunTrace('wizard', needsFirstRun ? 'opening the wizard' : 'setup already finished; no wizard', { onboardingComplete });

  if (needsFirstRun) {
    await window.openFirstRunDialog();
  } else {
    // No wizard needed — auto-satisfy user-driven conditions so the
    // coordinator can proceed as soon as the backend boots.
    console.log('[FirstRunCoordinator] First-run wizard not needed — auto-satisfying wizard conditions');
    await firstRunCoordinator.setCondition('credentialsSet');
    await firstRunCoordinator.setCondition('wizardFinished');
    await firstRunCoordinator.setCondition('aiConnected');
    await firstRunCoordinator.setCondition('credentialsSaved');
  }
  firstRunDialogComplete = true;
}

/**
 * Detect macOS Gatekeeper App Translocation. When a quarantined app is
 * launched without being moved via Finder (e.g. run straight from the DMG or
 * ~/Downloads), macOS executes it from a randomized read-only mount under
 * /private/var/.../AppTranslocation/. The VM cannot be provisioned from
 * there, so startup fails with unhelpful errors.
 * Catch it up front and tell the user how to fix it.
 *
 * @returns true if the app is translocated (a fatal dialog was shown and the
 * app is quitting); the caller should abort startup.
 */
async function checkForAppTranslocation(): Promise<boolean> {
  if (os.platform() !== 'darwin') {
    return false;
  }
  const appPath = Electron.app.getAppPath();

  if (!appPath.includes('/AppTranslocation/') && !process.execPath.includes('/AppTranslocation/')) {
    return false;
  }

  const title = 'Move Sulla Desktop to your Applications folder';
  const detail = [
    'macOS is running Sulla Desktop from a temporary read-only location ("App Translocation"). ' +
    'This happens when the app is launched directly from the disk image or the Downloads folder, ' +
    'and it prevents the virtual machine from starting.',
    '',
    'To fix this:',
    '1. Quit Sulla Desktop.',
    '2. In Finder, drag Sulla Desktop into the Applications folder. ' +
    '(Use Finder — copying with the terminal will not clear the quarantine.)',
    '3. Launch Sulla Desktop from the Applications folder.',
    '',
    'If it is already in Applications and you still see this message, run this in Terminal, then relaunch:',
    'xattr -dr com.apple.quarantine "/Applications/Sulla Desktop.app"',
  ].join('\n');

  console.log(`App Translocation detected: running from ${ appPath }; refusing to start.`);

  if (noModalDialogs) {
    console.log(`Fatal error:\n${ title }\n\n${ detail }`);
  } else {
    await Electron.dialog.showMessageBox({
      type:      'error',
      title,
      message:   title,
      detail,
      buttons:   ['Quit'],
      defaultId: 0,
    });
  }

  gone = true;
  Electron.app.quit();

  return true;
}

async function checkForRootPrivs() {
  if (isRoot()) {
    await window.openDenyRootDialog();
    gone = true;
    Electron.app.quit();
  }
}

async function checkPrerequisites() {
  const osPlatform = os.platform();
  let messageId: window.reqMessageId = 'ok';
  const args: any[] = [];

  switch (osPlatform) {
  case 'linux': {
    // TODO: This whole testing for nested virtualization is wrong. All we should test for is if
    // hardware acceleration is available, e.g. checking /proc/cpuinfo for "vmx" (Intel) or "svm" (AMD).
    if (process.arch === 'x64') {
      // Required: Nested virtualization enabled
      const nestedFiles = [
        '/sys/module/kvm_amd/parameters/nested',
        '/sys/module/kvm_intel/parameters/nested'];

      messageId = 'linux-nested';
      for (const nestedFile of nestedFiles) {
        try {
          const data = await fs.promises.readFile(nestedFile, { encoding: 'utf8' });

          if (data && (data.toLowerCase().startsWith('y') || data.startsWith('1'))) {
            messageId = 'ok';
            break;
          }
        } catch {
        }
      }
    }
    break;
  }
  case 'darwin': {
    // Required: macOS 13 or newer (the Sulla runtime needs Virtualization.framework from 13).
    if (semver.gt('13.0.0', getMacOsVersion())) {
      messageId = 'macOS-release';
    }
    break;
  }
  }

  if (messageId !== 'ok') {
    await window.openUnmetPrerequisitesDialog(messageId, ...args);
    gone = true;
    Electron.app.quit();
  }
}

/**
 * Check if there are any reasons that would mean it makes no sense to continue
 * starting the app.  Should be invoked before attempting to start the backend.
 */
async function checkBackendValid() {
  const invalidReason = await k8smanager.getBackendInvalidReason();

  if (invalidReason) {
    await handleFailure(invalidReason);
    gone = true;
    Electron.app.quit();
  }
}

/**
 * Start the VM backend.
 */
async function startBackend() {
  await checkBackendValid();

  // A string describing why we're ignoring the request.
  const ignoreReason = {
    [State.STOPPED]:  undefined, // Normal start is accepted.
    [State.STARTING]: 'Ignoring duplicate attempt to start backend while starting backend.',
    [State.STARTED]:  'Ignoring attempt to start already-started backend.',
    [State.STOPPING]: 'Ignoring attempt to start backend while stopping.',
    [State.ERROR]:    undefined, // Attempting start from error state is fine.
    [State.DISABLED]: 'Ignoring attempt to start already-started backend.',
  }[k8smanager.state];

  if (ignoreReason) {
    console.debug(ignoreReason);

    return;
  }
  firstRunLastStartFailure = undefined;
  try {
    launchedVmResources = {
      memoryInGB: cfg.virtualMachine.memoryInGB,
      numberCPUs: cfg.virtualMachine.numberCPUs,
    };
    await startK8sManager();
  } catch (err) {
    handleFailure(err);
  } finally {
    window.send('extensions/changed');
  }
}

/**
 * Start the backend.
 *
 * @note Callers are responsible for handling errors thrown from here.
 */
async function startK8sManager() {
  const changedContainerEngine = currentContainerEngine !== cfg.containerEngine.name;

  currentContainerEngine = cfg.containerEngine.name;

  if (changedContainerEngine) {
    setupImageProcessor();
  }
  await k8smanager.start(cfg);

  const { initializeExtensionManager } = await import('@pkg/main/extensions/manager');

  await initializeExtensionManager(k8smanager.containerEngineClient, cfg);
  window.send('extensions/changed');
}

/**
 * We need to deactivate the current imageProcessor, if there is one,
 * so it stops processing events,
 * and also tell the image event-handler about the new image processor.
 *
 * Some container engines support namespaces, so we need to specify the current namespace
 * as well. It should be done here so that the consumers of the `current-engine-changed`
 * event will operate in an environment where the image-processor knows the current namespace.
 */

function setupImageProcessor() {
  const imageProcessor = getImageProcessor(cfg.containerEngine.name, k8smanager);

  currentImageProcessor?.deactivate();
  if (!imageEventHandler) {
    imageEventHandler = new ImageEventHandler(imageProcessor);
  }

  imageEventHandler.imageProcessor = imageProcessor;
  currentImageProcessor = imageProcessor;
  currentImageProcessor?.activate();
  currentImageProcessor.namespace = cfg.images.namespace;
  window.send('k8s-current-engine', cfg.containerEngine.name);
}

interface K8sError {
  errCode: number | string
}

function isK8sError(object: any): object is K8sError {
  return 'errCode' in object;
}

// Restart intent is owned by restartCoordinator so menu, updater and future
// support-session callers all share this shutdown path.

Electron.app.on('before-quit', async(event) => {
  const triggerStack = new Error('before-quit trigger trace').stack;

  console.log(`[Shutdown] before-quit fired — gone=${ gone }, shuttingDown=${ shuttingDown }, restart=${ restartKind() ?? 'none' }`);
  console.log(`[Shutdown] before-quit call stack:\n${ triggerStack }`);
  if (gone) {
    console.log('[Shutdown] before-quit: already gone, emitting "quit" and returning');
    mainEvents.emit('quit');

    return;
  }
  if (shuttingDown) {
    console.log('[Shutdown] before-quit: shutdown already in progress, suppressing duplicate');
    event.preventDefault();

    return;
  }
  // Quitting on Finishing drops sign-ins held only in memory: the wizard
  // asks first and quits again itself if the owner confirms.
  if (shouldHoldQuitForFirstRun(() => window.holdQuitForFirstRun())) {
    console.log('[Shutdown] before-quit: held while the first-run wizard asks to confirm');
    event.preventDefault();

    return;
  }
  shuttingDown = true;
  try { getWakeAdmission().dispose() } catch { /* not ready */ }
  const shutdownStartedAt = Date.now();
  let shutdownDeadlineReached = false;
  const logShutdownPhase = (label: string, startedAt: number, result: string = 'ok') => {
    const message = `phase=${ label } ms=${ Date.now() - startedAt } result=${ result }`;

    console.log(`[Shutdown] ${ message }`);
    sullaLog({ topic: 'shutdown', level: result === 'ok' ? 'info' : 'warn', message });
  };
  event.preventDefault();
  // Remove native page surfaces immediately so each agent renderer can paint
  // the original StartupOverlay in shutdown mode during the slower phases.
  const overlayStartedAt = Date.now();
  let overlayResult = 'ok';
  const agentWindows = window.getAgentWindows();
  for (const agentWindow of agentWindows) {
    if (agentWindow.isDestroyed()) continue;
    try {
      for (const child of [...agentWindow.contentView.children]) {
        try { agentWindow.contentView.removeChildView(child); } catch { /* already detached */ }
      }
      agentWindow.webContents.send('app:shutting-down');
    } catch (error) {
      overlayResult = 'partial';
      console.warn(`[Shutdown] Could not prepare shutdown overlay for agent window ${ agentWindow.id }:`, error);
    }
  }
  logShutdownPhase('agent-window-overlays', overlayStartedAt, overlayResult);
  const internalTabsStartedAt = Date.now();
  console.log('[Shutdown] phase=internal-tab-views.beginShutdown status=starting');
  void import('@pkg/window/internalTabViewManager')
    .then(({ InternalTabViewManager }) => {
      InternalTabViewManager.getInstance().beginShutdown();
      logShutdownPhase('internal-tab-views.beginShutdown', internalTabsStartedAt);
    })
    .catch(error => {
      console.warn('[Shutdown] Internal tab view shutdown gate failed:', error);
      logShutdownPhase('internal-tab-views.beginShutdown', internalTabsStartedAt, 'error');
    });
  const browserTabsStartedAt = Date.now();
  console.log('[Shutdown] phase=browser-tab-views.beginShutdown status=starting');
  void import('@pkg/window/browserTabViewManager')
    .then(({ BrowserTabViewManager }) => {
      BrowserTabViewManager.getInstance().beginShutdown();
      logShutdownPhase('browser-tab-views.beginShutdown', browserTabsStartedAt);
    })
    .catch(error => {
      console.warn('[Shutdown] Browser tab view shutdown gate failed:', error);
      logShutdownPhase('browser-tab-views.beginShutdown', browserTabsStartedAt, 'error');
    });
  const readinessStartedAt = Date.now();
  agentExecutionReadiness.close();
  logShutdownPhase('agent-execution-readiness.close', readinessStartedAt);
  const agentDrain = import('@pkg/agent/services/BackendGraphWebSocketService').then(({ drainAgentExecution }) => drainAgentExecution());
  console.log('[Shutdown] before-quit: preventDefault called, closing HTTP servers');

  // ── Safety-net: force-exit if graceful shutdown exceeds 60 seconds ──
  // The detached macOS installer has its own process-tree stop/kill sequence;
  // never let this deadline await VM teardown and strand the update handoff.
  const SHUTDOWN_DEADLINE_MS = 60_000;
  const forceExitTimer = setTimeout(() => {
    shutdownDeadlineReached = true;
    const deadlineMessage = `Graceful shutdown exceeded ${ SHUTDOWN_DEADLINE_MS / 1000 }s — force-exiting`;

    sullaLog({ topic: 'shutdown', level: 'error', message: deadlineMessage });
    console.error(`[Shutdown] ${ deadlineMessage }`);
    logShutdownPhase('graceful-total', shutdownStartedAt, 'deadline');
    if (isRestartRequested()) {
      gone = true;
      console.error('[Restart] Hard shutdown deadline reached; terminating the owned runtime before restart handoff');
      const runtimeStopStartedAt = Date.now();
      try {
        forceStopOwnedSullaRuntime();
        logShutdownPhase('runtime.force-stop.deadline', runtimeStopStartedAt);
      } catch (error) {
        console.error('[Restart] Forced runtime stop failed', error);
        logShutdownPhase('runtime.force-stop.deadline', runtimeStopStartedAt, 'error');
      }
      // The synchronous SIGKILL above cannot be delayed by runtime teardown;
      // update handoff now reaches app.exit instead of waiting on a promise.
      completeRestart();
    } else process.exit(1);
  }, SHUTDOWN_DEADLINE_MS);

  // Keep this referenced: otherwise the safety deadline cannot rescue a process
  // whose remaining handles are all owned by Chromium/native teardown.

  // ── Helper: wrap a promise with a timeout ──
  const withTimeout = <T>(label: string, ms: number, promise: Promise<T>): Promise<T | void> => {
    sullaLog({ topic: 'shutdown', level: 'info', message: `Starting '${ label }' (timeout ${ ms }ms)` });
    const startedAt = Date.now();
    let result: 'ok' | 'timeout' = 'ok';

    let timer: ReturnType<typeof setTimeout>;

    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        result = 'timeout';
        const msg = `'${ label }' timed out after ${ ms }ms — skipping`;

        console.warn(`[Shutdown] ${ msg }`);
        sullaLog({ topic: 'shutdown', level: 'warn', message: msg });
        resolve();
      }, ms);
      timer.unref();
    });

    return Promise.race([
      promise.then((v) => {
        sullaLog({ topic: 'shutdown', level: 'info', message: `'${ label }' completed` });

        return v;
      }),
      timeoutPromise,
    ]).finally(() => {
      clearTimeout(timer);
      console.log(`[Shutdown] phase=${ label } ms=${ Date.now() - startedAt } result=${ result }`);
    });
  };

  if (isRestartRequested()) {
    console.log(`[Restart] Graceful shutdown started for ${ restartKind() } restart`);
  }
  // Restart phases are budgeted to finish before the 60s overall deadline.
  const restart = isRestartRequested();
  const phaseTimeout = (quitMs: number, restartMs: number) => restart ? restartMs : quitMs;

  await withTimeout('agent-execution-drain', phaseTimeout(10_000, 5_000), agentDrain);

  // Vault lock is handled by ServiceLifecycleManager in sullaEnd()

  await withTimeout('httpCommandServer.close', phaseTimeout(5_000, 3_000), httpCommandServer?.closeServer() ?? Promise.resolve());
  await withTimeout('httpCredentialHelperServer.close', phaseTimeout(5_000, 3_000), httpCredentialHelperServer.closeServer());

  /// /////////////////////////////////////////////////////////////////////////////
  // SULLA DESKTOP - START
  // Commands to shut down database connections
  /// /////////////////////////////////////////////////////////////////////////////

  // Shut down audio-driver (restore audio output, release capture, remove driver)
  try {
    await withTimeout('audioDriver.shutdown', phaseTimeout(5_000, 3_000), audioDriver.shutdown());
    console.log('[Shutdown] Audio driver shut down');
  } catch (err) {
    console.error('[Shutdown] Audio driver shutdown error:', err);
  }

  // Close any bookmark preview tunnels (cloudflared children) opened for
  // Sulla Mobile / Sulla Cloud.
  try {
    const { previewShares } = await import('@pkg/main/previewShare');

    await withTimeout('previewShares.closeAll', phaseTimeout(3_000, 2_000), previewShares.closeAll());
  } catch (err) {
    console.error('[Shutdown] Preview share shutdown error:', err);
  }

  // Restore armed Twilio voice webhooks and stop any dedicated live-voice tunnel
  // BEFORE the secrets server and Vault shut down so credentials remain available.
  try {
    const { TwilioVoiceShutdownRegistry } = await import('@pkg/main/voice/twilio/lifecycle');

    await withTimeout('twilioVoiceBridge.shutdownAll', phaseTimeout(6_000, 4_000), TwilioVoiceShutdownRegistry.shutdownAll(6_000));
  } catch (err) {
    console.error('[Shutdown] Twilio voice bridge shutdown error:', err);
  }

  // Shut down threat-proxy host-side refresh timer. The proxy container lives
  // with the Sulla runtime and stops when it stops.
  try {
    await withTimeout('threatProxy.shutdown', phaseTimeout(2_000, 1_000), threatProxy.shutdown());
    console.log('[Shutdown] Threat proxy shut down');
  } catch (err) {
    console.error('[Shutdown] Threat proxy shutdown error:', err);
  }

  // Shut down the capability-token secrets HTTP server.
  try {
    await withTimeout('sulla-secrets-server/shutdown', phaseTimeout(5_000, 3_000), (async() => {
      const { stopSullaSecretsServer } = await import('@pkg/main/sullaSecretsServer');

      await stopSullaSecretsServer();
    })());
    console.log('[Shutdown] Sulla secrets server shut down');
  } catch (err) {
    console.error('[Shutdown] Sulla secrets server shutdown error:', err);
  }

  sullaLog({ topic: 'shutdown', level: 'info', message: 'Calling sullaEnd()' });
  console.log('[Shutdown] before-quit: calling sullaEnd()');
  // A process restart must release the VM, data disk, ports and every child.
  await withTimeout('sullaEnd(full)', phaseTimeout(30_000, 15_000), sullaEnd('full'));
  sullaLog({ topic: 'shutdown', level: 'info', message: 'sullaEnd() complete' });
  console.log('[Shutdown] before-quit: sullaEnd() complete');

  /// /////////////////////////////////////////////////////////////////////////////
  // SULLA DESKTOP - END
  /// /////////////////////////////////////////////////////////////////////////////

  const shutdownMode = isRestartRequested() ? `RESTART (${ restartKind() })` : 'FULL QUIT';

  // ── Graceful container stop ──
  // Stop all running Docker containers with a 30-second grace period BEFORE
  // shutting down the container engine.  This gives databases (MySQL, Postgres)
  // time to flush InnoDB/WAL buffers instead of being SIGKILL'd when the
  // Docker daemon or VM is torn down. The Sulla runtime saves the running VM
  // instead, and its guest stops containers itself when it has to shut down.
  if (!isSullaRuntimeActive()) {
    await withTimeout('docker-containers-stop', phaseTimeout(45_000, 10_000), (async() => {
      try {
        const run = util.promisify(execFile);
        const env = new SullaDockerEnvironment().buildEnv();
        const { stdout } = await run('docker', ['ps', '-q'], { timeout: 5_000, env });
        const ids = stdout.trim();

        if (ids) {
          const containerIds = ids.split('\n').filter(Boolean);

          sullaLog({ topic: 'shutdown', level: 'info', message: `Gracefully stopping ${ containerIds.length } container(s) with 30s timeout` });
          await run('docker', ['stop', '-t', '30', ...containerIds], { timeout: phaseTimeout(40_000, 9_000), env });
          sullaLog({ topic: 'shutdown', level: 'info', message: 'All containers stopped gracefully' });
        }
      } catch (err: any) {
        sullaLog({ topic: 'shutdown', level: 'warn', message: `Container graceful stop failed: ${ err.message }` });
      }
    })());
  }

  sullaLog({ topic: 'shutdown', level: 'info', message: `${ shutdownMode } PATH — stopping k8smanager, extensions, integrations` });
  console.log(`[Shutdown] ${ shutdownMode } — stopping k8smanager, extensions, integrations`);
  try {
    await withTimeout('extensions/shutdown', phaseTimeout(10_000, 5_000), mainEvents.tryInvoke('extensions/shutdown') ?? Promise.resolve());

    // Always stop the runtime before a process restart. Leaving it alive races
    // the replacement process for its data disk, sockets and host ports.
    if (isSullaRuntimeActive()) suspendSullaRuntimeOnNextStop();
    await withTimeout('k8smanager.stop', phaseTimeout(60_000, 30_000), k8smanager?.stop() ?? Promise.resolve());

    await withTimeout('shutdown-integrations', phaseTimeout(10_000, 5_000), mainEvents.tryInvoke('shutdown-integrations') ?? Promise.resolve());

    sullaLog({ topic: 'shutdown', level: 'info', message: `${ shutdownMode } completed cleanly` });
    console.log(`[Shutdown] ${ shutdownMode } completed cleanly.`);
  } catch (ex: any) {
    sullaLog({ topic: 'shutdown', level: 'error', message: `Quit error: ${ isK8sError(ex) ? ex.errCode : (ex.errCode ?? '<unknown>') }`, error: ex });
    console.log(`[Shutdown] Full quit error: ${ isK8sError(ex) ? ex.errCode : (ex.errCode ?? '<unknown>') }`);
    handleFailure(ex);
  } finally {
    gone = true;
    if (!shutdownDeadlineReached) logShutdownPhase('graceful-total', shutdownStartedAt);
    sullaLog({ topic: 'shutdown', level: 'info', message: 'Calling app.quit()' });
    if (process.env['APPIMAGE']) {
      await integrationManager.removeSymlinksOnly();
    }
    const exitStartedAt = Date.now();
    if (isRestartRequested()) {
      completeRestart();
      console.log(`[Shutdown] phase=restart-handoff ms=${ Date.now() - exitStartedAt } result=started`);
    } else {
      // Do not use app.quit() here: it performs another cancellable before-quit
      // pass and waits for renderer/webContents teardown. All data-safe phases
      // have completed, so release Chromium owners and bypass that wait.
      // app.exit() skips will-quit and Chromium's storage flush, so do both
      // first (bounded): will-quit stops the Files provider, the stranded
      // scheduler and sleep prevention; localStorage holds window/tab layout.
      const willQuitStartedAt = Date.now();
      try {
        await withTimeout('will-quit handlers', 3_000, (async() => {
          const willQuitEvent = { preventDefault: () => undefined, defaultPrevented: false } as unknown as Electron.Event;
          Electron.app.emit('will-quit', willQuitEvent);
        })());
        console.log(`[Shutdown] phase=will-quit.emit ms=${ Date.now() - willQuitStartedAt } result=ok`);
      } catch (error) {
        console.warn('[Shutdown] will-quit handlers failed:', error);
      }
      const flushStartedAt = Date.now();
      await withTimeout('storage flush', 3_000, Promise.allSettled([
        Promise.resolve(Electron.session.defaultSession.flushStorageData()),
        Electron.session.defaultSession.cookies.flushStore(),
        Electron.session.fromPartition('persist:sulla-browser').cookies.flushStore(),
      ]));
      console.log(`[Shutdown] phase=storage.flush ms=${ Date.now() - flushStartedAt } result=ok`);
      const closeStartedAt = Date.now();
      try {
        const { InternalTabViewManager } = await import('@pkg/window/internalTabViewManager');
        InternalTabViewManager.getInstance().destroyAll();
        console.log(`[Shutdown] phase=internal-tab-views.destroyAll ms=${ Date.now() - closeStartedAt } result=ok`);
      } catch (error) {
        console.warn('[Shutdown] Internal tab view teardown failed:', error);
        console.log(`[Shutdown] phase=internal-tab-views.destroyAll ms=${ Date.now() - closeStartedAt } result=error`);
      }
      const contentStartedAt = Date.now();
      for (const contents of Electron.webContents.getAllWebContents()) {
        if (!contents.isDestroyed()) {
          try { contents.close({ waitForBeforeUnload: false }); } catch { /* already gone */ }
        }
      }
      console.log(`[Shutdown] phase=webContents.close ms=${ Date.now() - contentStartedAt } result=ok`);
      const windowsStartedAt = Date.now();
      for (const win of Electron.BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) { try { win.destroy(); } catch { /* already closing */ } }
      }
      console.log(`[Shutdown] phase=BrowserWindows.destroy ms=${ Date.now() - windowsStartedAt } result=ok`);
      console.log(`[Shutdown] phase=app.exit ms=${ Date.now() - exitStartedAt } result=started`);
      Electron.app.exit(0);
    }
  }
});

Electron.app.on('will-quit', () => resourceRecorder.stop());

Electron.app.on('window-all-closed', () => {
  // On macOS, hide the dock icon.
  Electron.app.dock?.hide();
});

Electron.app.on('activate', async() => {
  // On macOS it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  if (!firstRunDialogComplete) {
    // Bring back a minimized or hidden wizard instead of doing nothing.
    firstRunTrace('wizard', 'Dock click; bringing the wizard back', { shown: window.showFirstRunWindow() });

    return;
  }
  await protocolsRegistered;
  window.openMain();
});

mainEvents.on('backend-locked-update', (backendIsLocked, action) => {
  if (backendIsLocked) {
    window.send('backend-locked', action);
  } else {
    window.send('backend-unlocked');
  }
});

mainEvents.on('backend-locked-check', async() => {
  await doesBackendLockExist();
});

ipcMainProxy.on('backend-state-check', async() => {
  await doesBackendLockExist();
});

ipcMainProxy.on('settings-read', (event) => {
  event.reply('settings-read', cfg);
});

// This is the synchronous version of the above; we still use
// ipcRenderer.sendSync in some places, so it's required for now.
ipcMainProxy.on('settings-read', (event) => {
  console.debug(`event settings-read in main: ${ JSON.stringify(cfg) }`);
  event.returnValue = cfg;
});

ipcMainProxy.handle('settings-read' as any, () => cfg);

ipcMainProxy.handle('start-backend' as any, async() => {
  if (!(Electron.app?.isPackaged ?? true) && process.env.SULLA_E2E === '1') {
    firstRunAiSignInReady = true;
    window.send('first-run-ai:ready');
    return;
  }
  // Never await the boot here: the first one takes minutes, and the wizard
  // must keep moving while it runs. startBackend reports its own failures.
  if (!backendStarted) {
    backendStarted = true;
    firstRunTrace('wizard', 'starting the workspace', { memoryInGB: cfg.virtualMachine.memoryInGB, numberCPUs: cfg.virtualMachine.numberCPUs });
    void startBackend().catch(err => console.error('[FirstRun] Could not start the workspace:', err));

    return;
  }

  const resourcesChanged = launchedVmResources && (
    launchedVmResources.memoryInGB !== cfg.virtualMachine.memoryInGB ||
    launchedVmResources.numberCPUs !== cfg.virtualMachine.numberCPUs
  );

  if (resourcesChanged) {
    const context = { interactive: false };

    // A restart in the middle of the first install (image download, disk
    // creation) is unsafe; wait until the current start settles.
    if (backendIsBusy()) {
      firstRunTrace('wizard', 'VM size changed while the workspace is starting; restarting once it settles');
      pendingRestartContext = context;
    } else {
      firstRunTrace('wizard', 'VM size changed; restarting the workspace');
      void doK8sReset('fullRestart', context).catch(err => console.error('[FirstRun] Could not restart the workspace:', err));
    }
  }
});

// Check the two things most likely to make the first VM boot fail before the
// user starts it. The 10 GB disk floor is the installer's existing minimum.
ipcMainProxy.handle('first-run-preflight' as any, async() => {
  if (!(Electron.app?.isPackaged ?? true) && process.env.SULLA_E2E === '1') {
    const forced = process.env.SULLA_E2E_PREFLIGHT;
    if (forced === 'offline') return { ok: false, kind: 'network', message: 'Sulla could not reach the internet. Check your connection, then retry.' };
    if (forced === 'low-disk') return { ok: false, kind: 'disk', message: 'Sulla needs at least 10 GB of free disk space to install its private workspace. Free some space, then retry.' };
    return { ok: true, availableDiskGB: 100 };
  }
  const MIN_DISK_GB = 10;
  let availableDiskGB: number | null = null;

  try {
    const stats = fs.statfsSync(Electron.app.getPath('userData'));

    availableDiskGB = stats.bavail * stats.bsize / (1024 ** 3);
  } catch (err) {
    console.warn('[FirstRun] Could not read free disk space:', err);
  }
  if (availableDiskGB !== null && availableDiskGB < MIN_DISK_GB) {
    return {
      ok:      false,
      kind:    'disk',
      message: `Sulla needs at least ${ MIN_DISK_GB } GB of free disk space to install its private workspace. Free some space, then retry.`,
    };
  }

  // Any HTTP answer, even an error page, means the Mac is online. Ask the
  // website and the Cloud API (same base as main/sullaCloudAuth.ts) so one
  // blocked host or a HEAD-hostile CDN doesn't stop setup.
  const reach = (url: string) => Electron.net.fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(15_000) });

  try {
    const response = await Promise.any([reach('https://sulladesktop.com/'), reach(PRODUCTION_CLOUD_ORIGIN)]);

    firstRunTrace('wizard', 'preflight: online', { httpStatus: response.status, url: response.url });
  } catch (err) {
    console.warn('[FirstRun] Network preflight failed:', err);
    firstRunTrace('wizard', 'preflight: could not reach the internet', { error: Array.isArray((err as any)?.errors) ? (err as any).errors.map((e: any) => String(e?.message ?? e)) : String(err) });

    return {
      ok:          false,
      kind:        'network',
      canContinue: true,
      message:     'Sulla could not reach the internet. Check your connection and retry, or continue anyway.',
    };
  }

  return { ok: true, availableDiskGB };
});

ipcMainProxy.handle('startup/retry' as any, (event) => {
  const errorWindow = Electron.BrowserWindow.fromWebContents(event.sender);

  if (!errorWindow || errorWindow !== window.getWindow('KubernetesError')) {
    throw new Error('Startup retry is only available from the startup error window');
  }

  if (k8smanager.state === State.STARTING) return { started: false };

  setImmediate(() => {
    errorWindow?.close();
    void startBackend();
  });

  return { started: true };
});

function assertFirstRunOrMainSender(event: Electron.IpcMainInvokeEvent): void {
  const sender = Electron.BrowserWindow.fromWebContents(event.sender);
  if (sender !== window.getWindow('first-run') && !window.isAgentWebContents(event.sender)) {
    throw new Error('First-run AI state is only available from a trusted Sulla window');
  }
}

// The AI step asks whether sign-in can start. First-run sign-in keeps tokens
// in memory (no database, no vault), and Claude only needs the VM to run
// `claude setup-token`, so a running runtime is enough. Waiting for Postgres
// left Claude stuck on "Waiting for Sulla…" because Postgres waits on the vault.
ipcMainProxy.handle('first-run-ai:status', (event) => {
  assertFirstRunOrMainSender(event);
  return { ready: firstRunAiSignInReady || isSullaRuntimeActive() };
});

// Finishing screen signed the user in to their AI provider. Make that
// sign-in the active account and the primary model, then let the wizard close.
ipcMainProxy.handle('first-run-ai:connected', async(event, providerId: string) => {
  assertFirstRunOrMainSender(event);
  if (!['claude-code', 'codex', 'grok'].includes(providerId)) {
    throw new Error(`Unknown first-run AI provider: ${ providerId }`);
  }
  console.log(`[FirstRunCoordinator] AI provider connected: ${ providerId }`);
  try {
    const { hasPendingCredential } = await import('@pkg/main/firstRun/pendingCredentials');
    const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
    const { getModelProviderService } = await import('@pkg/agent/services/ModelProviderService');

    if (!hasPendingCredential(providerId)) await getIntegrationService().setActiveAccount(providerId, 'oauth');
    await getModelProviderService().reconcilePrimaryProvider(true);
  } catch (err) {
    // Postgres is normally unavailable during first run. applyFirstRunChoices
    // repeats this selection once it is ready, while pending credentials remain
    // the source of truth until the vault can accept them.
    console.warn('[FirstRunCoordinator] Could not make the new sign-in primary yet:', err);
  }
  await firstRunCoordinator.setCondition('aiConnected');
});

/// /////////////////////////////////////////////////////////////////////////////
// SULLA DESKTOP
/// /////////////////////////////////////////////////////////////////////////////

await onMainProxyLoad(ipcMainProxy).catch((error) => {
  mainIpcRegistration.markFailed(error);
  throw error;
});

// ModelProviderService is initialized via the service lifecycle in sulla.ts
// (depends on 'database-manager' + 'redis' to guarantee DB is ready before loading state).

// Legacy model-changed from renderers that haven't migrated yet — forward to the service
ipcMainProxy.on('model-changed', async(_event, data) => {
  try {
    const { getModelProviderService } = await import('@pkg/agent/services/ModelProviderService');
    const svc = getModelProviderService();
    const providerId = data.type === 'local' ? 'ollama' : (data as any).provider || 'ollama';
    await svc.selectModel(providerId, data.model);
  } catch (err) {
    console.warn('[Background] Legacy model-changed forwarding failed:', err);
  }
});

// Error reporting — fire-and-forget from renderer
ipcMainProxy.on('error-report/submit', (_event, report) => {
  submitErrorReport(report).catch((err) => {
    console.error('[ErrorReporter] Failed to submit:', err);
  });
});

// Error reporting — invoke from renderer (awaitable)
ipcMainProxy.handle('error-report/invoke' as any, async(_event: any, report: any) => {
  return await submitErrorReport(report);
});

// User submitted credentials in the first-run wizard
ipcMainProxy.handle('start-sulla-custom-env' as any, async() => {
  console.log('[FirstRunCoordinator] start-sulla-custom-env IPC received — setting credentialsSet');
  await firstRunCoordinator.setCondition('credentialsSet');
});

// The wizard moved to a step. One awaited call saves the step and sets the
// coordinator condition, so a crash can't leave one without the other.
// Index 3 is the "Finishing" screen — see stepNames in pages/FirstRun.vue.
ipcMainProxy.handle('first-run-wizard-step' as any, async(event: Electron.IpcMainInvokeEvent, step: any) => {
  requireFirstRunStateSender(event);
  const target = Number.isInteger(step) ? Math.min(Math.max(step, 0), FIRST_RUN_LAST_STEP) : 0;

  console.log('[FirstRunCoordinator] Wizard reached step:', target);
  firstRunTrace('wizard', `step recorded: ${ target }`, { requested: step });
  if (target < FIRST_RUN_LAST_STEP) return updateFirstRunState({ step: target });
  // Already recorded this launch (a reload resumed Finishing): keep the
  // saved-sign-in flag as it is.
  if (firstRunCoordinator.isConditionMet('wizardFinished')) return getFirstRunState();

  return await markFirstRunWizardFinished();
});

/**
 * Reaching Finishing means every user-driven screen is complete. AI may be
 * connected now or deferred; either way the wizard must not recur. The
 * sign-ins are still only in memory, so remember that until the vault has
 * them: a relaunch before then asks for the password again.
 */
async function markFirstRunWizardFinished() {
  const state = updateFirstRunState({ onboardingComplete: true, step: FIRST_RUN_LAST_STEP, credentialsSaved: false });

  await firstRunCoordinator.setCondition('wizardFinished');
  // A retained in-memory handoff is sufficient to finish first run. The
  // vault is deliberately not a setup dependency; persistence begins after
  // closeFirstRunWindow marks credentialsSaved in the state file.
  await firstRunCoordinator.setCondition('credentialsSaved');

  return state;
}

/**
 * Whether the vault is unlocked and holds every sign-in made during setup.
 * `vaultServiceReady` says the vault service is up, so saving can start:
 * Finishing only calls it stuck from then on, not while the VM installs.
 */
async function firstRunCredentialsStatus(): Promise<{ saved: boolean; waitingOn: string[]; vaultServiceReady: boolean }> {
  const { getServiceLifecycleManager } = await import('@pkg/agent/services/ServiceLifecycleManager');
  const lifecycle = getServiceLifecycleManager();
  const vaultServiceReady = lifecycle.serviceStatuses().some(({ name, status }) => name === 'vault' && status === 'ready');

  // Pending credentials are intentionally held in memory throughout first
  // run. They are ready for the post-setup flush and must not hold the UI.
  return { saved: true, waitingOn: [], vaultServiceReady };
}

/** A vault was created on this Mac (same files doFirstRunDialog checks). */
function firstRunVaultExists(): boolean {
  return [
    path.join(paths.appHome, 'vault-v2-key.enc'),
    path.join(paths.sullaConfig, 'vault-key.enc'),
  ].some(candidate => fs.existsSync(candidate));
}

ipcMainProxy.handle('first-run:credentials-status' as any, (event: Electron.IpcMainInvokeEvent) => {
  requireFirstRunStateSender(event);

  return firstRunCredentialsStatus();
});

// Finishing's Try again: write whatever is still held in memory now instead
// of waiting for the next retry.
ipcMainProxy.handle('first-run:retry-credentials' as any, async(event: Electron.IpcMainInvokeEvent) => {
  requireFirstRunStateSender(event);
  const { flushPendingCredentials } = await import('@pkg/main/firstRun/pendingCredentials');
  const result = await flushPendingCredentials().catch((err) => {
    console.warn('[FirstRun] Retrying the sign-in save failed:', err);

    return { flushed: [], failed: [], error: err instanceof Error ? err.message : String(err) };
  });
  const status = await firstRunCredentialsStatus();

  firstRunTrace('wizard', 'Try again: saving sign-ins now', { ...result, waitingOn: status.waitingOn });

  return status;
});

// After a reload, the Cloud sign-in may already be in the vault rather than
// in memory. The account step uses this to avoid asking for it again.
// Setup is slow, stalled or failed and the owner chose to go on. Open the
// app now: it has its own startup screen, and a failed start shows there
// with Retry. The sign-ins stay in memory and keep retrying in the
// background. The state file still says they are unsaved, so a relaunch
// before they land asks for the password again instead of opening an app
// with no account.
ipcMainProxy.handle('first-run:continue-anyway' as any, async(event: Electron.IpcMainInvokeEvent) => {
  requireFirstRunStateSender(event);
  const { waitingOn } = await firstRunCredentialsStatus().catch(() => ({ waitingOn: ['unknown'] }));
  firstRunTrace('wizard', 'Open Sulla anyway: closing the wizard before setup finished', {
    waitingOn, deployCompleted: firstRunCoordinator.isConditionMet('deployCompleted'), backendFailed: !!firstRunBackendFailure, backendState: k8smanager.state,
  });
  // Every condition the close gate needs, so this always closes the wizard.
  if (!firstRunCoordinator.isConditionMet('wizardFinished')) await markFirstRunWizardFinished();
  await firstRunCoordinator.setCondition('credentialsSaved');
  await firstRunCoordinator.setCondition('deployCompleted');
});

ipcMainProxy.handle('first-run:account-saved' as any, async(event: Electron.IpcMainInvokeEvent) => {
  requireFirstRunStateSender(event);
  const { getServiceLifecycleManager } = await import('@pkg/agent/services/ServiceLifecycleManager');
  const { isCloudSignedIn } = await import('@pkg/main/sullaCloudAuth');

  const unlocked = getServiceLifecycleManager().isVaultUnlocked();
  const saved = unlocked && await isCloudSignedIn().catch(() => false);
  // A vault on disk may still be starting after a relaunch; the wizard waits
  // for it before asking for the password again.
  const vaultExists = firstRunVaultExists();

  firstRunTrace('wizard', 'checked whether the vault holds the Cloud sign-in', { vaultUnlocked: unlocked, saved, vaultExists });

  return { saved, vaultExists };
});

ipcMainProxy.handle('first-run:wizard-status' as any, (event: Electron.IpcMainInvokeEvent) => {
  requireFirstRunStateSender(event);

  return {
    wizardFinished: firstRunCoordinator.isConditionMet('wizardFinished'),
    backendFailure: firstRunBackendFailure,
  };
});

ipcMainProxy.handle('first-run:retry-backend' as any, (event: Electron.IpcMainInvokeEvent) => {
  requireFirstRunStateSender(event);
  firstRunTrace('wizard', 'Try again: restarting the workspace', { backendState: k8smanager.state });
  if (k8smanager.state === State.STARTING) return { started: false };
  firstRunBackendFailure = null;
  firstRunBackendFailurePayload = undefined;
  // Every wizard screen that shows the failure clears it now.
  window.getWindow('first-run')?.webContents.send('first-run:backend-failed', null);
  setImmediate(() => {
    void startBackend();
  });

  return { started: true };
});

// The header Quit button closes the wizard like the red button does, so it
// gets the same "Setup isn't finished" confirmation.
ipcMainProxy.handle('first-run:quit' as any, (event: Electron.IpcMainInvokeEvent) => {
  requireFirstRunStateSender(event);
  const firstRunWindow = window.getWindow('first-run');

  firstRunTrace('wizard', 'header Quit clicked');
  if (firstRunWindow && !firstRunWindow.isDestroyed()) {
    firstRunWindow.close();

    return;
  }
  Electron.app.quit();
});

function requireFirstRunStateSender(event: Electron.IpcMainInvokeEvent) {
  const senderWindow = Electron.BrowserWindow.fromWebContents(event.sender);

  if (!senderWindow || (senderWindow !== window.getWindow('first-run') && !window.isAgentWebContents(event.sender))) {
    throw new Error('First-run state is only available to trusted setup windows');
  }
}

ipcMainProxy.handle('first-run-state:get' as any, (event) => {
  requireFirstRunStateSender(event);

  return getFirstRunState();
});

ipcMainProxy.handle('first-run-state:set' as any, (event, patch) => {
  requireFirstRunStateSender(event);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || 'version' in patch) throw new Error('Invalid first-run state patch');
  // Completion is main's call (first-run-wizard-step), never the renderer's.
  if ('onboardingComplete' in patch || 'credentialsSaved' in patch) throw new Error('Invalid first-run state patch');

  return updateFirstRunState(patch);
});

ipcMainProxy.handle('first-run-test-autopilot:get' as any, (event) => {
  requireFirstRunStateSender(event);

  return firstRunTestAutopilot;
});

ipcMainProxy.handle('first-run-test-autopilot:cloud-fake' as any, (event) => {
  requireFirstRunStateSender(event);
  if (firstRunTestAutopilot !== 'cloud-fake') throw new Error('Cloud fake is only available to the cloud-fake test autopilot');

  return { ok: true, accountExists: false };
});

ipcMainProxy.handle('first-run-test-autopilot:failed' as any, (event, message) => {
  requireFirstRunStateSender(event);
  if (!firstRunTestAutopilot) throw new Error('Test autopilot is not active');
  console.error(`[FirstRunAutopilot] ${ String(message) }`);
  Electron.app.exit(203);
});

/// /////////////////////////////////////////////////////////////////////////////
// SULLA DESKTOP
/// /////////////////////////////////////////////////////////////////////////////

ipcMainProxy.on('images-namespaces-read', (event) => {
  if ([State.STARTED, State.DISABLED].includes(k8smanager.state)) {
    currentImageProcessor?.relayNamespaces();
  }
});

// Renderers outside the main window (tray panel, dialogs) open Preferences or Docker as main-window tabs.
ipcMainProxy.on('dashboard-open', (_event, section) => {
  window.openDocker(section);
});

ipcMainProxy.on('preferences-open', (_event, section) => {
  window.openPreferences(section);
});

// Links in Preferences like "Open Passwords" open that tab in the main window.
ipcMainProxy.on('preferences/open-main-tab', (_event, mode) => {
  sendAgentCommand('open-tab', { mode });
});

ipcMainProxy.on('get-debugging-statuses', () => {
  window.send('is-debugging', settingsImpl.runInDebugMode(cfg.application.debug));
  window.send('always-debugging', settingsImpl.runInDebugMode(false));
});
function writeSettings(arg: RecursivePartial<RecursiveReadonly<settings.Settings>>) {
  try {
    console.log('[Background] Writing settings:', JSON.stringify(arg, null, 2));
    settingsImpl.save(settingsImpl.merge(cfg, arg));
    mainEvents.emit('settings-update', cfg);
  } catch (err) {
    console.error('[Background] Error writing settings:', err);
    throw err;
  }
}

// Renderer settings use their own model instance, but must not bootstrap until
// the authoritative main-process lifecycle has observed both Postgres and Redis.
const startupEvents = new Set(['first-content-frame', 'window-context-hydration', 'user-data-path', 'wait-for-backends', 'settings-bootstrap', 'settings-ready', 'settings-ready-from-fallback', 'extensions-ready-from-local', 'extension-initialization', 'extensions-ready', 'marketplace-fetch', 'renderer-settings-bootstrap']);
const trustedStartupSender = (event: Electron.IpcMainInvokeEvent, windowKey: string | undefined): boolean => {
  // Internal tab-host renderers are trusted only through registered ownership;
  // browser-tab session content and unknown renderers remain untrusted.
  return isTrustedStartupSender(event.sender, windowKey, AppStartupTelemetry.startupId, Electron.session.fromPartition(BROWSER_SESSION_PARTITION));
};

ipcMainProxy.handle('sulla-startup:stage', (event, payload: { startupId: string; windowKey: string; event: string; status: 'start' | 'end' | 'failure'; elapsedMs: number }) => {
  if (!trustedStartupSender(event, payload?.windowKey) || payload?.startupId !== AppStartupTelemetry.startupId || !startupEvents.has(payload?.event) || !['start', 'end', 'failure'].includes(payload?.status) || !Number.isFinite(payload?.elapsedMs)) return false;
  // The renderer's clock is a different process clock: log it under its own name and source so it is never mistaken for a main-process elapsedMs.
  console.info(`[WindowBoot] ${ JSON.stringify({ startupId: payload.startupId, windowKey: payload.windowKey, event: payload.event, status: payload.status, timestamp: new Date().toISOString(), rendererElapsedMs: Math.round(payload.elapsedMs), elapsedSource: 'renderer' }) }`);
  return true;
});

ipcMainProxy.handle('sulla-settings:wait-for-backends', async(event, payload: { startupId: string; windowKey: string }) => {
  const startupId = payload?.startupId;
  const windowKey = payload?.windowKey;
  if (!trustedStartupSender(event, windowKey) || startupId !== AppStartupTelemetry.startupId) throw new Error('Untrusted startup readiness request');
  // Monotonic main-process clock: performance.now() never jumps with wall-clock changes. Never subtract it from a renderer or other-process value.
  const beganAt = performance.now();
  const lifecycle = getServiceLifecycleManager();
  const report = (name: string, status: string, attempts?: number) => console.info(`[WindowBoot] ${ JSON.stringify({ startupId, windowKey, event: name, status, timestamp: new Date().toISOString(), elapsedMs: Math.round(performance.now() - beganAt), elapsedSource: 'main', ...(attempts === undefined ? {} : { attempts }) }) }`);
  const reportReadiness = (state: { name: string; status: string; attempts: number }) => {
    if (['postgres', 'redis', 'database-manager'].includes(state.name)) report(`${ state.name }-readiness`, state.status, state.attempts);
  };
  lifecycle.serviceStatuses().forEach(reportReadiness);
  const onServiceStatus = (state: { name: string; status: string; attempts: number }) => reportReadiness(state);
  lifecycle.on('service:status', onServiceStatus);
  report('database-manager-readiness', 'start');
  try {
    await lifecycle.waitUntilStarted('database-manager', 3 * 60_000);
    report('database-manager-readiness', 'end');
  } catch (error) {
    report('database-manager-readiness', 'failure');
    throw error;
  } finally {
    lifecycle.off('service:status', onServiceStatus);
  }
});

// ── Capture Studio IPC ──────────────────────────────────────────────────
// Source enumeration is registered once by registerCaptureStudioRpc().

ipcMainProxy.handle('capture-studio:check-permissions', () => {
  const result: Record<string, string> = {
    screen:     'granted',
    camera:     'granted',
    microphone: 'granted',
  };
  if (process.platform === 'darwin') {
    const { systemPreferences } = Electron;
    if (systemPreferences.getMediaAccessStatus) {
      result.screen = systemPreferences.getMediaAccessStatus('screen');
      result.camera = systemPreferences.getMediaAccessStatus('camera');
      result.microphone = systemPreferences.getMediaAccessStatus('microphone');
    }
  }
  return result;
});

ipcMainProxy.handle('sulla-settings:get', async(_event: any, key: string) => {
  try {
    return await SullaSettingsModel.get(key);
  } catch (e: any) {
    console.warn('[sulla-settings:get] Failed:', key, e.message);
    return null;
  }
});

ipcMainProxy.handle('sulla-settings:set', async(_event: any, key: string, value: any, cast?: string) => {
  try {
    return await SullaSettingsModel.set(key, value, cast);
  } catch (e: any) {
    console.warn('[sulla-settings:set] Failed:', key, e.message);
  }
});

ipcMainProxy.handle('settings-write', (event, arg) => {
  try {
    writeSettings(arg);

    event.sender.sendToFrame(event.frameId, 'settings-update', cfg);
  } catch (err) {
    console.error('[Background] Error in settings-write handler:', err);
    // Send error back to renderer
    event.sender.sendToFrame(event.frameId, 'settings-write-error', err);
    throw err;
  }
});

mainEvents.on('settings-write', writeSettings);

mainEvents.on('dialog-info', (args) => {
  window.getWindow(args.dialog)?.webContents.send('dialog/info', args);
});

ipcMainProxy.handle('transient-settings-fetch', () => {
  return Promise.resolve(TransientSettings.value);
});

ipcMainProxy.handle('transient-settings-update', (event, arg) => {
  TransientSettings.update(arg);
});

ipcMainProxy.on('k8s-state', (event) => {
  event.returnValue = k8smanager.state;
});

ipcMainProxy.on('k8s-current-engine', () => {
  window.send('k8s-current-engine', currentContainerEngine);
});

ipcMainProxy.on('k8s-reset', async(_, arg) => {
  await doK8sReset(arg, { interactive: true });
});

ipcMainProxy.handle('api-get-credentials', () => mainEvents.invoke('api-get-credentials'));

ipcMainProxy.handle('get-locked-fields', () => settingsImpl.getLockedSettings());

function backendIsBusy() {
  return [State.STARTING, State.STOPPING].includes(k8smanager.state);
}

async function doK8sReset(arg: 'fast' | 'wipe' | 'fullRestart', context: CommandWorkerInterface.CommandContext): Promise<void> {
  // If not in a place to restart than skip it
  if (backendIsBusy()) {
    console.log(`Skipping reset, invalid state ${ k8smanager.state }`);

    return;
  }

  try {
    switch (arg) {
    case 'fast':
      await k8smanager.reset(cfg);
      break;
    case 'fullRestart':
      await k8smanager.stop();
      console.log(`Stopped the backend cleanly.`);
      await startK8sManager();
      break;
    case 'wipe':
      console.log('Deleting VM to reset...');
      await k8smanager.del();
      console.log(`Deleted VM to reset exited cleanly.`);
      await startK8sManager();
      break;
    }
  } catch (ex) {
    if (context.interactive) {
      handleFailure(ex);
    } else {
      console.error(ex);
    }
  }
}

ipcMainProxy.on('k8s-restart', async() => {
  if (cfg.containerEngine.name !== currentContainerEngine) {
    return doK8sReset('fullRestart', { interactive: true });
  }
  try {
    switch (k8smanager.state) {
    case State.STOPPED:
    case State.STARTED:
    case State.DISABLED:
    case State.ERROR:
      // Calling start() will restart the backend, possible switching versions
      // as a side-effect. From ERROR this is the way to try again.
      await startK8sManager();
      break;
    default:
      console.log(`Ignoring restart request while the backend is ${ k8smanager.state }`);
    }
  } catch (ex) {
    handleFailure(ex);
  }
});

ipcMainProxy.on('k8s-progress', () => {
  window.send('k8s-progress', k8smanager.progress);
});

ipcMainProxy.handle('k8s-progress', () => {
  return k8smanager.progress;
});

ipcMainProxy.handle('startup-progress', () => {
  return getStartupProgressHub().snapshot();
});

/** Stop the backend and remove application state without an external helper. */
async function doFactoryReset(keepSystemImages: boolean) {
  if (isSullaRuntimeActive()) {
    // The runtime backend can't delete its VM yet; resetting here would leave
    // the runtime's disk behind.
    const message = 'Factory reset is not supported on the Sulla runtime yet';

    console.error(`[sulla-runtime] ${ message }`);
    Electron.dialog.showErrorBox('Factory reset', message);

    return;
  }
  await k8smanager.stop();
  await k8smanager.del();
  Electron.app.setLoginItemSettings({ openAtLogin: false });
  await pathManager.remove();
  await dockerDirManager.clearDockerContext();

  const preserved = new Set([paths.snapshots, paths.containerdShims]);
  const appHomeEntries = await fs.promises.readdir(paths.appHome, { withFileTypes: true }).catch(() => []);
  const removals = [paths.altAppHome, paths.config, paths.logs, paths.extensionRoot];

  for (const entry of appHomeEntries) {
    const candidate = path.join(paths.appHome, entry.name);
    if (!preserved.has(candidate)) removals.push(candidate);
  }
  if (!keepSystemImages) removals.push(paths.cache);

  await Promise.allSettled(removals.map(target => fs.promises.rm(target, { recursive: true, force: true })));
  Electron.app.quit();
}

ipcMainProxy.on('factory-reset', (event, keepSystemImages) => {
  doFactoryReset(keepSystemImages);
});

ipcMainProxy.on('show-logs', async(event) => {
  const error = await Electron.shell.openPath(paths.logs);

  if (error) {
    const browserWindow = agentWindowFromSender(event.sender);
    const options: MessageBoxOptions = {
      message: error,
      type:    'error',
      title:   `Error opening logs`,
      detail:  `Please manually open ${ paths.logs }`,
    };

    console.error(`Failed to open logs: ${ error }`);
    if (browserWindow) {
      await Electron.dialog.showMessageBox(browserWindow, options);
    } else {
      await Electron.dialog.showMessageBox(options);
    }
  }
});


ipcMainProxy.on('get-app-version', async(event) => {
  event.reply('get-app-version', await getVersion());
});

ipcMainProxy.on('snapshot', (event, args) => {
  event.reply('snapshot', args);
});

ipcMainProxy.on('snapshot-cancel', () => {
  window.send('snapshot-cancel');
});

ipcMainProxy.on('dialog/error', (event, args) => {
  window.getWindow(args.dialog)?.webContents.send('dialog/error', args);
});

ipcMainProxy.on('dialog/close', (_event, args) => {
  window.getWindow(args.dialog)?.webContents.send('dialog/close', args);
});

ipcMainProxy.handle('versions/macOs', () => {
  return getMacOsVersion();
});

ipcMainProxy.handle('host/isArm', () => {
  return process.arch === 'arm64';
});

ipcMainProxy.on('help/preferences/open-url', async() => {
  Help.preferences.openUrl(await getVersion());
});

ipcMainProxy.handle('show-message-box', (_event, options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> => {
  return window.showMessageBox(options, false);
});

ipcMainProxy.handle('show-message-box-rd', async(_event, options: Electron.MessageBoxOptions, modal = false) => {
  const mainWindow = modal ? window.getWindow('main') : null;

  const dialog = window.openDialog(
    'Dialog',
    {
      modal,
      parent: mainWindow || undefined,
      frame:  true,
      title:  options.title,
      height: 225,
    });

  let response: any;

  dialog.webContents.on('ipc-message', (_event, channel, args) => {
    if (channel === 'dialog/mounted') {
      dialog.webContents.send('dialog/options', options);
    }

    if (channel === 'dialog/close') {
      response = args || { response: options.cancelId };
      dialog.close();
    }
  });

  dialog.on('close', () => {
    if (response) {
      return;
    }

    response = { response: options.cancelId };
  });

  await (new Promise<void>((resolve) => {
    dialog.on('closed', resolve);
  }));

  return response;
});

ipcMainProxy.handle('show-snapshots-confirm-dialog', async(
  event,
  options: { window: Partial<Electron.MessageBoxOptions>, format: SnapshotDialog },
) => {
  const mainWindow = window.getWindow('main');

  const dialog = window.openDialog(
    'SnapshotsDialog',
    {
      title:   'Snapshots',
      modal:   true,
      parent:  mainWindow || undefined,
      frame:   true,
      movable: true,
      height:  365,
      width:   640,
    });

  if (os.platform() !== 'linux' && mainWindow && dialog) {
    window.centerDialog(mainWindow, dialog, 0, 50);
  }

  let response: any;

  dialog.webContents.on('ipc-message', (_event, channel, args) => {
    if (channel === 'dialog/mounted') {
      options.format.type = 'question';
      dialog.webContents.send('dialog/options', options);
    }

    if (channel === 'dialog/close') {
      response = args || { response: options.window.cancelId };
      dialog.close();
    }
  });

  dialog.on('close', () => {
    if (response) {
      return;
    }

    response = { response: options.window.cancelId };
  });

  await (new Promise<void>((resolve) => {
    dialog.on('closed', resolve);
  }));

  return response;
});

ipcMainProxy.handle('show-snapshots-blocking-dialog', async(
  event,
  options: { window: Partial<Electron.MessageBoxOptions>, format: SnapshotDialog },
) => {
  const dialogId = 'SnapshotsDialog';

  if (window.getWindow(dialogId)) {
    return;
  }

  const mainWindow = window.getWindow('main');

  const dialog = window.openDialog(
    dialogId,
    {
      modal:   true,
      parent:  mainWindow || undefined,
      frame:   false,
      movable: false,
      height:  500,
      width:   700,
    },
    false);

  const onMainWindowMove = () => {
    if (mainWindow && dialog) {
      window.centerDialog(mainWindow, dialog);
    }
  };

  if (mainWindow && dialog) {
    if (os.platform() === 'linux') {
      /** Lock dialog position */
      mainWindow.on('move', onMainWindowMove);
    } else {
      /** Center the dialog on main window, only for MacOs, Windows */
      window.centerDialog(mainWindow, dialog, 0, 50);
    }
  }

  let response: any;

  dialog.webContents.on('ipc-message', (_event, channel, args) => {
    if (channel === 'dialog/mounted') {
      if (os.platform() !== 'darwin') {
        mainWindow?.webContents.send('window/blur', true);
      }

      options.format.type = 'operation';
      dialog.webContents.send('dialog/options', options);
      event.sender.sendToFrame(event.frameId, 'dialog/mounted');
    }

    if (channel === 'dialog/close') {
      response = args || { response: options.window.cancelId };
      dialog.close();
    }
  });

  dialog.on('close', () => {
    if (os.platform() !== 'darwin') {
      mainWindow?.webContents.send('window/blur', false);
    }

    if (os.platform() === 'linux' && mainWindow) {
      mainWindow.off('move', onMainWindowMove);
    }

    if (response) {
      return;
    }

    response = { response: options.window.cancelId };
  });

  await (new Promise<void>((resolve) => {
    dialog.on('closed', resolve);
  }));

  return response;
});

function showErrorDialog(title: string, message: string, fatal?: boolean) {
  if (noModalDialogs) {
    console.log(`Fatal Error:\n${ title }\n\n${ message }`);
  } else {
    Electron.dialog.showErrorBox(title, message);
  }
  if (fatal) {
    Electron.app.quit();
  }
}

/**
 * While the wizard is open, show a failed start there with Try again instead
 * of a native error window. Returns false when there is no open wizard.
 */
function showFirstRunBackendFailure(payload: any, plainDetail?: string): boolean {
  const firstRunWindow = window.getWindow('first-run');

  if (shuttingDown || gone || firstRunDialogComplete || !firstRunWindow || firstRunWindow.isDestroyed()) return false;
  console.error('[FirstRun] Backend failed to start during setup:', payload);
  const detail = plainDetail || (payload instanceof Error ? payload.message : typeof payload?.message === 'string' ? payload.message : '');
  const diskFull = firstRunLastStartFailure?.reason === 'disk-space' || /ENOSPC|no space left/i.test(detail);
  const message = diskFull
    ? (firstRunLastStartFailure?.reason === 'disk-space' ? firstRunLastStartFailure.message : 'Your Mac ran out of disk space. Free up at least 10 GB, then try again.')
    : 'Sulla\'s private workspace didn\'t start.';

  firstRunBackendFailure = { message, detail: diskFull ? undefined : detail || undefined };
  firstRunBackendFailurePayload = payload;
  firstRunTrace('wizard', 'workspace failed to start; showing Try again in the wizard', { error: detail, diskFull, backendState: k8smanager.state });
  firstRunWindow.webContents.send('first-run:backend-failed', firstRunBackendFailure);

  return true;
}

async function handleFailure(payload: any) {
  if (shuttingDown || gone) {
    return;
  }

  // First launch boots in parallel with onboarding. While the wizard is open,
  // a start failure shows there with Try again instead of a native error
  // window, and the wizard stays open rather than handing off to a broken app.
  if (showFirstRunBackendFailure(payload)) return;

  // No wizard window (yet): keep the old behaviour of opening the app degraded.
  if (!firstRunDialogComplete && k8smanager.state === State.STARTING) {
    console.warn('[FirstRun] Backend is still booting; suppressing startup dialog:', payload);
    mainEvents.emit('sulla-managed-services-failed');

    return;
  }

  let titlePart = 'Error Starting Sulla Desktop';
  let message = 'There was an unknown error starting Sulla Desktop';
  let secondaryMessage = '';

  if (payload instanceof BackendError) {
    ({ name: titlePart, message } = payload);
  } else if (payload instanceof LockedFieldError) {
    showErrorDialog(titlePart, payload.message, true);

    return;
  } else if (payload instanceof DeploymentProfileError) {
    showErrorDialog('Failed to load the deployment profile', payload.message, true);

    return;
  } else if (payload instanceof FatalCommandLineOptionError) {
    showErrorDialog('Error in command-line options', payload.message, true);

    return;
  } else if (payload instanceof Error) {
    secondaryMessage = payload.toString();
  } else if (typeof payload === 'number') {
    message = `Sulla Desktop was unable to start with the following exit code: ${ payload }`;
  } else if ('errorCode' in payload) {
    message = payload.message || message;
    titlePart = payload.context || titlePart;
  }
  console.log(`Sulla Desktop was unable to start:`, payload);
  await new FailureLifecycle<FailureDetails>({
    isShuttingDown:    () => shuttingDown || gone,
    // getFailureDetails is going to read from existing log files.
    // Wait 1 second before reading them to allow recent writes to appear in them.
    waitForLogs:       () => util.promisify(setTimeout)(1_000),
    getFailureDetails: () => k8smanager.getFailureDetails(payload),
    showFailureDetails: async(failureDetails) => {
      if (noModalDialogs) {
        console.log(titlePart);
        console.log(secondaryMessage || message);
        // Since the log is to a file, we need to pretty-print it; otherwise the
        // message will just be `[Object object]`.
        console.log(JSON.stringify(failureDetails, undefined, 2));
        gone = true;
        Electron.app.quit();
      } else {
        await window.openKubernetesErrorMessageWindow(titlePart, secondaryMessage || message, failureDetails);
      }
    },
    showFallback: () => {
      if (noModalDialogs) {
        console.log(titlePart);
        console.log(message);
        gone = true;
        Electron.app.quit();
      } else {
        showErrorDialog(titlePart, message, payload instanceof BackendError && payload.fatal);
      }
    },
    onFailureDetailsError: e => console.log(`Failed to get failure details: `, e),
  }).reportUnlessShuttingDown();
}

function doFullRestart(context: CommandWorkerInterface.CommandContext) {
  doK8sReset('fullRestart', context).catch((err: any) => {
    console.log(`Error restarting: ${ err }`);
  });
}

async function getExtensionManager() {
  const getEM = (await import('@pkg/main/extensions/manager')).default;

  return await getEM();
}

function newK8sManager() {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const mgr = K8sFactory(arch);

  mgr.on('state-changed', (state: State) => {
    getStartupProgressHub().onBackendState(String(state));
    try {
      mainEvents.emit('k8s-check-state', mgr);

      if ([State.STARTED, State.DISABLED].includes(state)) {
        currentImageProcessor?.relayNamespaces();
      }

      window.send('k8s-check-state', state);

      if (pendingRestartContext !== undefined && !backendIsBusy()) {
        // If we restart immediately the QEMU process in the VM doesn't always respond to a shutdown messages
        setTimeout(doFullRestart, 2_000, pendingRestartContext);
        pendingRestartContext = undefined;
      }
    } catch (ex) {
      console.error(ex);
    }
  });

  mgr.on('progress', () => {
    window.send('k8s-progress', mgr.progress);
    getStartupProgressHub().onBackendProgress(mgr.progress);
  });

  mgr.on('show-notification', (notificationOptions: Electron.NotificationConstructorOptions) => {
    (new Electron.Notification(notificationOptions)).show();
  });

  return mgr;
}

function validateEarlySettings(cfg: settings.Settings, newSettings: RecursivePartial<settings.Settings>, lockedFields: settings.LockedSettingsType): void {
  const [, errors] = new SettingsValidator().validateSettings(cfg, newSettings, lockedFields);

  if (errors.length > 0) {
    throw new LockedFieldError(`Error in deployment profiles:\n${ errors.join('\n') }`);
  }
}

/**
 * Implement the methods that HttpCommandServer needs to service its requests.
 * These methods do two things:
 * 1. Verify the semantics of the parameters (the server just checks syntax).
 * 2. Provide a thin wrapper over existing functionality in this module.
 * Getters, on success, return status 200 and a string that may be JSON or simple.
 * Setters, on success, return status 202, possibly with a human-readable status note.
 * The `requestShutdown` method is a special case that never returns.
 */
class BackgroundCommandWorker implements CommandWorkerInterface {
  protected settingsValidator = new SettingsValidator();

  /**
   * Use the settings validator to validate settings after doing any
   * initialization.
   */
  protected validateSettings(existingSettings: settings.Settings, newSettings: RecursivePartial<settings.Settings>) {
    return this.settingsValidator.validateSettings(existingSettings, newSettings, settingsImpl.getLockedSettings());
  }

  getSettings() {
    return jsonStringifyWithWhiteSpace(cfg);
  }

  getLockedSettings() {
    return jsonStringifyWithWhiteSpace(settingsImpl.getLockedSettings());
  }





  factoryReset(keepSystemImages: boolean) {
    doFactoryReset(keepSystemImages);
  }

  async k8sReset(context: CommandWorkerInterface.CommandContext, mode: 'fast' | 'wipe') {
    return await doK8sReset(mode, context);
  }

  /**
   * Execute the preference update for services that don't require a backend restart.
   */
  async handleSettingsUpdate(newConfig: settings.Settings): Promise<void> {
    await k8smanager.handleSettingsUpdate(newConfig);
  }

  /**
   * Check semantics of SET commands:
   * - verify that setting names are recognized, and validate provided values
   * - returns an array of two strings:
   *   1. a description of the status of the request, if it was valid
   *   2. a list of any errors in the request body.
   * @param specifiedNewSettings: a subset of the Settings object, containing the desired values
   * @returns [{string} description of final state if no error, {string} error message]
   */
  async updateSettings(context: CommandWorkerInterface.CommandContext, specifiedNewSettings: RecursivePartial<settings.Settings>): Promise<[string, string]> {
    let errors: string[] = [];
    let needToUpdate = false;
    let newSettings: RecursivePartial<settings.Settings> = {};

    try {
      newSettings = settingsImpl.migrateSpecifiedSettingsToCurrentVersion(specifiedNewSettings, false);
      [needToUpdate, errors] = this.validateSettings(cfg, newSettings);
    } catch (ex: any) {
      errors.push(ex.message);
    }
    if (errors.length > 0) {
      return ['', `errors in attempt to update settings:\n${ errors.join('\n') }`];
    }
    if (needToUpdate) {
      writeSettings(newSettings);
      // cfg is a global, and at this point newConfig has been merged into it :(
      window.send('settings-update', cfg);
      window.send('preferences/changed');
    } else {
      // Obviously if there are no settings to update, there's no need to restart.
      return ['no changes necessary', ''];
    }

    // Update the values that doesn't need a restart of the backend.
    await this.handleSettingsUpdate(cfg);

    // Check if the newly applied preferences demands a restart of the backend.
    const restartReasons = await k8smanager.requiresRestartReasons(cfg);

    if (Object.keys(restartReasons).length === 0) {
      return ['settings updated; no restart required', ''];
    }

    // Trigger a restart of the backend (possibly delayed).
    if (!backendIsBusy()) {
      pendingRestartContext = undefined;
      setImmediate(doFullRestart, context);

      return ['reconfiguring Sulla Desktop to apply changes (this may take a while)', ''];
    } else {
      // Call doFullRestart once the UI is finished starting or stopping
      pendingRestartContext = context;

      return ['UI is currently busy, but will eventually be reconfigured to apply requested changes', ''];
    }
  }

  async proposeSettings(context: CommandWorkerInterface.CommandContext, newSettings: RecursivePartial<settings.Settings>): Promise<[string, string]> {
    const [, errors] = this.validateSettings(cfg, newSettings);

    if (errors.length > 0) {
      return ['', `Errors in proposed settings:\n${ errors.join('\n') }`];
    }
    const result = await k8smanager?.requiresRestartReasons(newSettings ?? {}) ?? {};

    return [JSON.stringify(result), ''];
  }

  async requestShutdown() {
    httpCommandServer?.closeServer();
    httpCredentialHelperServer.closeServer();
    await k8smanager.stop();
    Electron.app.quit();
  }

  getTransientSettings() {
    return jsonStringifyWithWhiteSpace(TransientSettings.value);
  }

  updateTransientSettings(
    context: CommandWorkerInterface.CommandContext,
    newTransientSettings: RecursivePartial<TransientSettings>,
  ): Promise<[string, string]> {
    const [needToUpdate, errors] = this.settingsValidator.validateTransientSettings(TransientSettings.value, newTransientSettings);

    return Promise.resolve(((): [string, string] => {
      if (errors.length > 0) {
        return ['', `errors in attempt to update Transient Settings:\n${ errors.join('\n') }`];
      }
      if (needToUpdate) {
        TransientSettings.update(newTransientSettings);

        return ['Updated Transient Settings', ''];
      }

      return ['No changes necessary', ''];
    })());
  }

  async listExtensions() {
    const extensionManager = await getExtensionManager();

    if (!extensionManager) {
      return undefined;
    }
    const extensions = await extensionManager.getInstalledExtensions();
    const entries = await Promise.all(extensions.map(async x => [x.id, {
      version:   x.version,
      metadata:  await x.metadata,
      labels:    await x.labels,
      extraUrls: await x.extraUrls,
      status:    await x.getRunningState(),
    }] as const));

    return Object.fromEntries(entries);
  }

  async startExtension(id: string): Promise<void> {
    const em = await getExtensionManager();

    if (!em) {
      throw new Error('Extension manager is not ready yet.');
    }
    await em.startExtension(id);
    window.send('extensions/changed');
  }

  async stopExtension(id: string): Promise<void> {
    const em = await getExtensionManager();

    if (!em) {
      throw new Error('Extension manager is not ready yet.');
    }
    await em.stopExtension(id);
    window.send('extensions/changed');
  }

  async getExtensionStatus(id: string): Promise<'running' | 'stopped' | 'not_installed'> {
    const em = await getExtensionManager();

    if (!em) {
      throw new Error('Extension manager is not ready yet.');
    }

    return await em.getExtensionStatus(id);
  }

  async installExtension(id: string, state: 'install' | 'uninstall', options?: { deleteData?: boolean }): Promise<{ status: number, data?: any }> {
    const em = await getExtensionManager();

    if (!em) {
      return { status: 503, data: 'Extension manager is not ready yet.' };
    }
    const extension = await em.getExtension(id, { preferInstalled: state === 'uninstall' });

    if (!extension) {
      return { status: 404, data: `The extension ${ id } is not in the Sulla marketplace` };
    }

    if (state === 'install') {
      console.debug(`Installing extension ${ id }...`);
      try {
        const { enabled, list } = cfg.application.extensions.allowed;

        if (await extension.install(enabled ? list : undefined)) {
          return { status: 201 };
        } else {
          return { status: 204 };
        }
      } catch (ex: any) {
        if (isExtensionError(ex)) {
          switch (ex.code) {
          case ExtensionErrorCode.INVALID_METADATA:
            return { status: 422, data: `The extension ${ id } has invalid extension metadata` };
          case ExtensionErrorCode.FILE_NOT_FOUND:
            return { status: 422, data: `The extension ${ id } failed to install: ${ ex.message }` };
          case ExtensionErrorCode.INSTALL_DENIED:
            return { status: 403, data: `The extension ${ id } is not an allowed extension` };
          }
        }
        throw ex;
      } finally {
        window.send('extensions/changed');
      }
    } else {
      console.debug(`Uninstalling extension ${ id }...`);
      try {
        if (await extension.uninstall({ deleteData: options?.deleteData })) {
          return { status: 201 };
        } else {
          return { status: 204 };
        }
      } catch (ex: any) {
        if (isExtensionError(ex)) {
          switch (ex.code) {
          case ExtensionErrorCode.INVALID_METADATA:
            return { status: 422, data: `The extension ${ id } has invalid extension metadata` };
          }
        }
        throw ex;
      } finally {
        window.send('extensions/changed');
      }
    }
  }

  async getBackendState(): Promise<BackendState> {
    const backendIsLocked = await readBackendLockFile();

    return {
      vmState: k8smanager.state,
      locked:  !!backendIsLocked,
    };
  }

  async setBackendState(state: BackendState): Promise<void> {
    await doesBackendLockExist();
    switch (state.vmState) {
    case State.STARTED:
      cfg = settingsImpl.load(deploymentProfiles);
      mainEvents.emit('settings-update', cfg);

      setImmediate(() => {
        startBackend();
      });

      return;
    case State.STOPPED:
      setImmediate(() => {
        k8smanager.stop();
      });

      return;
    default:
      throw new Error(`invalid desired VM state "${ state.vmState }"`);
    }
  }

  async listSnapshots(context: CommandWorkerInterface.CommandContext) {
    return await Snapshots.list();
  }

  async createSnapshot(context: CommandWorkerInterface.CommandContext, snapshot: Snapshot) {
    Snapshots.assertSupported();
    await k8smanager.stop();
    try {
      return await Snapshots.create(snapshot);
    } finally {
      await startK8sManager();
    }
  }

  async restoreSnapshot(context: CommandWorkerInterface.CommandContext, name: string) {
    Snapshots.assertSupported();
    await k8smanager.stop();
    try {
      return await Snapshots.restore(name);
    } finally {
      await startK8sManager();
    }
  }

  async cancelSnapshot() {
    return await Snapshots.cancel();
  }

  async deleteSnapshot(context: CommandWorkerInterface.CommandContext, name: string) {
    return await Snapshots.delete(name);
  }
}

/**
 * Checks if Sulla Desktop was run as root.
 */
function isRoot(): boolean {
  const validPlatforms = ['linux', 'darwin'];

  if (!['linux', 'darwin'].includes(os.platform())) {
    throw new Error(`isRoot() can only be called on ${ validPlatforms }`);
  }

  return os.userInfo().uid === 0;
}

// Keep last: every module-level IPC handler above is now registered.
mainIpcRegistration.markRegistered();
