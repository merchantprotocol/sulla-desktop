// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Portions Copyright SUSE LLC and the Rancher Desktop contributors, licensed under
// the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// Modifications Copyright (c) 2025-2026 Praxeic Inc, licensed under the
// GPL-2.0-or-later (LICENSE).
// "Sulla" is a trademark. See TRADEMARK.md.

// This import is for the tray found in the macOS menu bar.

import os from 'os';
import path from 'path';

import Electron from 'electron';

import { State, VMBackend } from '@pkg/backend/backend';
import { DataDiskHealthParser, DataDiskHealthService, type DataDiskHealthStatus } from '@pkg/backend/sullaRuntime/DataDiskHealthService';
import { Settings } from '@pkg/config/settings';
import { PublicLinks } from '@pkg/config/publicLinks';
import { getIpcMainProxy } from '@pkg/main/ipcMain';
import mainEvents from '@pkg/main/mainEvents';
import { checkConnectivity } from '@pkg/main/networking';
import { createTrayPanel, toggleTrayPanel, sendPanelState, sendSettingsState, destroyTrayPanel } from '@pkg/main/trayPanel';
import { updateManager } from '@pkg/main/update/UpdateManager';
import { openSupportCenter } from '@pkg/window/supportCenter';
import Logging from '@pkg/utils/logging';
import { networkStatus } from '@pkg/utils/networks';
import paths from '@pkg/utils/paths';
import { isFirstRunTestInstance } from '@pkg/utils/instance';
import { send, openDocker, openPreferences, openUrlInApp } from '@pkg/window';
import { ensureAgentWindow } from '@pkg/window/agentWindows';

const console = Logging.background;
const ipcMainProxy = getIpcMainProxy(console);

/**
 * Tray is a class to manage the tray icon for sulla-desktop.
 */
export class Tray {
  protected trayMenu:           Electron.Tray;
  protected backendIsLocked = '';
  protected backendState = State.STOPPED;
  private settings:             Settings;
  private currentNetworkStatus: networkStatus = networkStatus.CHECKING;
  private static instance:      Tray;
  private networkState:         boolean | undefined;
  private diskHealthService?:   DataDiskHealthService;
  private readonly readDataDiskHealth = async(): Promise<DataDiskHealthStatus> => this.diskHealthService?.read() ?? DataDiskHealthParser.unknown();

  /**
   * @deprecated This native context menu is no longer displayed. The tray uses
   * a custom HTML panel (trayPanel/) instead. This array is kept temporarily
   * because updateMenu() mutates it to track state (enabled/disabled, labels)
   * before forwarding to sendPanelState(). It should be replaced with a
   * dedicated state object that the panel reads directly.
   */
  protected contextMenuItems: Electron.MenuItemConstructorOptions[] = [
    {
      id:    'main',
      label: 'Open Sulla',
      icon:  path.join(paths.resources, 'icons', 'logo-tray-Template@2x.png'),
      type:  'normal',
      click() {
        ensureAgentWindow();
      },
    },
    {
      id:    'secretary-mode',
      label: 'Secretary Mode',
      icon:  path.join(paths.resources, 'icons', 'automation-play.png'),
      type:  'normal',
      click() {
        const agentWindow = ensureAgentWindow();

        if (agentWindow) {
          const sendCommand = () => agentWindow.webContents.send('agent-command', { command: 'new-secretary-tab' });

          if (agentWindow.webContents.isLoading()) {
            agentWindow.webContents.once('did-finish-load', sendCommand);
          } else {
            sendCommand();
          }
        }
      },
    },
    { type: 'separator' },
    {
      id:    'docker',
      label: 'Docker',
      icon:  path.join(paths.resources, 'icons', 'logo-tray-Template@2x.png'),
      type:  'normal',
      click() {
        openDocker();
      },
    },
    {
      id:    'preferences',
      label: 'Preferences…',
      type:  'normal',
      click() {
        openPreferences();
      },
    },
    { type: 'separator' },
    {
      id:      'help',
      label:   'Help',
      icon:    path.join(paths.resources, 'icons', 'help-circle-16.png'),
      submenu: [
        {
          id:    'support',
          label: 'Get Support',
          icon:  path.join(paths.resources, 'icons', 'help-circle-16.png'),
          click() {
            openSupportCenter('home');
          },
        },
        {
          id:    'documentation',
          label: 'Documentation',
          icon:  path.join(paths.resources, 'icons', 'book-open-16.png'),
          click() {
            openUrlInApp(PublicLinks.documentation);
          },
        },
        {
          id:    'discussions',
          label: 'Discussions',
          icon:  path.join(paths.resources, 'icons', 'messages-circle-16.png'),
          click() {
            openUrlInApp(PublicLinks.support);
          },
        },
        { type: 'separator' },
        {
          id:    'issues',
          label: 'Issues',
          icon:  path.join(paths.resources, 'icons', 'issue-opened-16.png'),
          click() {
            openUrlInApp(PublicLinks.support);
          },
        },
        { type: 'separator' },
        {
          id:    'check-for-updates',
          label: 'Check updates',
          icon:  path.join(paths.resources, 'icons', 'refresh-cw-16.png'),
          click: async() => {
            await updateManager.checkForUpdates('manual');
          },
        },
      ],
    },
    {
      id:    'quit',
      label: 'Quit',
      icon:  path.join(paths.resources, 'icons', 'thin-x-16.png'),
      role:  'quit',
      type:  'normal',
    },
  ];

  private isMacOs = () => {
    return os.platform() === 'darwin';
  };

  private readonly trayIconsMacOs = {
    stopped:  path.join(paths.resources, 'icons', 'logo-tray-stopped-Template@2x.png'),
    starting: path.join(paths.resources, 'icons', 'logo-tray-starting-Template@2x.png'),
    started:  path.join(paths.resources, 'icons', 'logo-tray-Template@2x.png'),
    stopping: path.join(paths.resources, 'icons', 'logo-tray-stopping-Template@2x.png'),
    error:    path.join(paths.resources, 'icons', 'logo-tray-error-Template@2x.png'),
  };

  private readonly appIcon = path.join(paths.resources, 'icons', 'sulla-app-icon.png');

  private readonly trayIcons = {
    stopped:  '',
    starting: this.appIcon,
    started:  this.appIcon,
    stopping: '',
    error:    this.appIcon,
  };

  private readonly trayIconSet = this.isMacOs() ? this.trayIconsMacOs : this.trayIcons;

  private constructor(settings: Settings) {
    this.settings = settings;
    const trayIcon = isFirstRunTestInstance()
      ? Electron.nativeImage.createFromPath(this.appIcon).resize({ width: 18, height: 18 })
      : this.trayIconSet.starting;
    this.trayMenu = new Electron.Tray(trayIcon);
    this.trayMenu.setToolTip(isFirstRunTestInstance() ? 'Sulla (first-run test)' : 'Sulla Desktop');
    const menuItem = this.contextMenuItems.find(item => item.id === 'container-engine');

    if (menuItem) {
      menuItem.label = `Container engine: ${ this.settings.containerEngine.name }`;
    }

    // ── Custom panel popover (replaces native context menu on left-click) ──
    createTrayPanel(this.readDataDiskHealth, () => String(this.backendState));

    this.trayMenu.on('click', (_event, bounds) => {
      toggleTrayPanel(bounds, this.readDataDiskHealth, () => String(this.backendState));
    });

    // Right-click still shows a minimal native fallback menu
    const rightClickMenu = Electron.Menu.buildFromTemplate([
      {
        label: 'Show',
        click: () => {
          const bounds = this.trayMenu.getBounds();
          toggleTrayPanel(bounds);
        },
      },
      { type: 'separator' },
      { label: 'Quit', role: 'quit' },
    ]);
    this.trayMenu.on('right-click', () => {
      this.trayMenu.popUpContextMenu(rightClickMenu);
    });

    // No setContextMenu — it hijacks left-click on macOS.
    // State-driven icon changes still work via updateMenu().

    mainEvents.on('backend-locked-update', this.backendStateEvent);
    mainEvents.emit('backend-locked-check');
    mainEvents.on('k8s-check-state', this.k8sStateChangedEvent);
    mainEvents.on('settings-update', this.settingsUpdateEvent);
  }

  private backendStateEvent = (backendIsLocked: string) => {
    this.backendStateChanged(backendIsLocked);
  };

  private k8sStateChangedEvent = (mgr: VMBackend) => {
    this.diskHealthService = mgr.state === State.STARTED || mgr.state === State.DISABLED
      ? new DataDiskHealthService(mgr.executor)
      : undefined;
    this.k8sStateChanged(mgr.state);
  };

  private settingsUpdateEvent = (cfg: Settings) => {
    this.settings = cfg;
    this.settingsChanged();
    sendSettingsState({
      autoStart:         cfg.application.autoStart,
      startInBackground: cfg.application.startInBackground,
    });
  };

  private updateNetworkStatusEvent = (_: Electron.IpcMainEvent, status: boolean) => {
    this.handleUpdateNetworkStatus(status).catch((err:any) => {
      console.log('Error updating network status: ', err);
    });
  };

  /**
   * Checks for an existing instance of Tray. If one does not
   * exist, instantiate a new one.
   */
  public static getInstance(settings: Settings): Tray {
    Tray.instance ??= new Tray(settings);

    return Tray.instance;
  }

  /**
   * Hide the tray menu.
   */
  public hide() {
    destroyTrayPanel();
    this.trayMenu.destroy();
    mainEvents.off('k8s-check-state', this.k8sStateChangedEvent);
    mainEvents.off('settings-update', this.settingsUpdateEvent);
    ipcMainProxy.removeListener('update-network-status', this.updateNetworkStatusEvent);
  }

  /**
   * Show the tray menu.
   */
  public show() {
    if (this.trayMenu.isDestroyed()) {
      Tray.instance = new Tray(this.settings);
    }
  }

  protected async handleUpdateNetworkStatus(status: boolean) {
    if (!status) {
      this.currentNetworkStatus = networkStatus.OFFLINE;
    } else {
      this.currentNetworkStatus = await checkConnectivity('k3s.io') ? networkStatus.CONNECTED : networkStatus.OFFLINE;
    }
    mainEvents.emit('update-network-status', this.currentNetworkStatus === networkStatus.CONNECTED);
    send('update-network-status', this.currentNetworkStatus === networkStatus.CONNECTED);
    this.updateMenu();
  }

  protected backendStateChanged(backendIsLocked: string) {
    this.backendIsLocked = backendIsLocked;
    this.updateMenu();
  }

  /**
   * Called when the VM backend state has changed.
   * @param state The new backend state.
   */
  protected k8sStateChanged(state: State) {
    this.backendState = state;
    this.updateMenu();
  }

  /**
   * Called when the application settings have changed.
   */
  protected settingsChanged() {
    this.updateMenu();
  }

  protected updateMenu() {
    if (this.trayMenu.isDestroyed()) {
      return;
    }

    const ready = this.backendState === State.STARTED || this.backendState === State.DISABLED;
    let logo = this.trayIconSet.starting;

    if (ready) {
      logo = this.trayIconSet.started;
    } else if (this.backendState === State.ERROR) {
      logo = this.trayIconSet.error;
    } else if (this.backendState === State.STOPPING) {
      logo = this.trayIconSet.stopping;
    } else if (this.backendState === State.STOPPED) {
      logo = this.trayIconSet.stopped;
    }

    const containerEngineMenu = this.contextMenuItems.find(item => item.id === 'container-engine');

    if (containerEngineMenu) {
      const containerEngine = this.settings.containerEngine.name;

      containerEngineMenu.label = `dockerd (${ containerEngine })`;
    }
    const networkStatusItem = this.contextMenuItems.find(item => item.id === 'network-status');

    if (networkStatusItem) {
      networkStatusItem.label = `Network status: ${ this.currentNetworkStatus }`;
    }

    this.contextMenuItems
      .filter(item => item.id && ['preferences', 'quit'].includes(item.id))
      .forEach((item) => {
        item.enabled = !this.backendIsLocked;
      });

    // Linux/Windows use '' for stopped/stopping (no state icon); Electron throws on an empty path.
    if (logo) {
      this.trayMenu.setImage(logo);
    }

    // Forward state to the custom panel
    sendPanelState({ docker: ready ? 'STARTED' : 'STOPPED' });
  }
}
