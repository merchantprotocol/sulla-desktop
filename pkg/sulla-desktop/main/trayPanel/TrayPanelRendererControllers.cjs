// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

class TrayMenu {
  constructor(ipcRenderer) {
    this.ipcRenderer = ipcRenderer;
    this.inFlight = new Set();
  }

  bind(root) {
    root.querySelectorAll('[data-tray-action], [data-tray-mode]').forEach((button) => {
      button.addEventListener('click', () => { void this.open(button); });
    });
  }

  async open(button) {
    const action = this.actionFor(button);
    const key = action.type === 'section'
      ? `section:${action.mode}:${action.section || ''}:${action.studioSection || ''}`
      : action.type;
    if (this.inFlight.has(key)) return false;

    this.inFlight.add(key);
    try {
      await this.ipcRenderer.invoke('tray-panel:menu-action', action);
      return true;
    } catch {
      return false;
    } finally {
      this.inFlight.delete(key);
    }
  }

  actionFor(button) {
    const { trayAction, trayMode, section, studioSection } = button.dataset;
    if (trayMode) return { type: 'section', mode: trayMode, ...(section ? { section } : {}), ...(studioSection ? { studioSection } : {}) };
    return { type: trayAction };
  }
}

class DockerContainerPoller {
  constructor(fetchContainers, render, options = {}) {
    this.fetchContainers = fetchContainers;
    this.render = render;
    this.intervalMs = options.intervalMs ?? 5_000;
    this.timeoutMs = options.timeoutMs ?? 3_000;
    this.timers = options.timers ?? globalThis;
    this.cancelRequest = options.cancelRequest ?? (() => undefined);
    this.interval = undefined;
    this.inFlight = undefined;
    this.generation = 0;
    this.enabled = false;
  }

  setContext(visible, selectedTab) {
    const shouldPoll = visible === true && selectedTab === 'docker';
    if (shouldPoll === this.enabled) return;

    this.enabled = shouldPoll;
    this.generation += 1;
    if (this.interval !== undefined) this.timers.clearInterval(this.interval);
    this.interval = undefined;
    if (!this.enabled) {
      if (this.inFlight) this.cancelRequest();
      return;
    }

    void this.refresh();
    this.interval = this.timers.setInterval(() => { void this.refresh(); }, this.intervalMs);
  }

  refresh() {
    if (!this.enabled || this.inFlight) return Promise.resolve(false);
    const generation = this.generation;
    const request = Promise.resolve().then(() => this.fetchContainers());
    this.inFlight = request;
    // Keep the in-flight guard until the original request settles, even if the UI deadline wins.
    request.finally(() => {
      if (this.inFlight === request) this.inFlight = undefined;
    }).catch(() => undefined);

    let timeoutId;
    const timeout = new Promise((_resolve, reject) => {
      timeoutId = this.timers.setTimeout(() => reject(new Error('timeout')), this.timeoutMs);
    });

    return Promise.race([request, timeout]).then((snapshot) => {
      if (this.enabled && generation === this.generation) this.render(this.normalize(snapshot));
      return true;
    }).catch(() => {
      if (this.enabled && generation === this.generation) this.render({ state: 'error', containers: [] });
      return false;
    }).finally(() => this.timers.clearTimeout(timeoutId));
  }

  normalize(snapshot) {
    const state = ['running', 'stopped', 'starting', 'error'].includes(snapshot?.state) ? snapshot.state : 'error';
    return { state, containers: Array.isArray(snapshot?.containers) ? snapshot.containers : [] };
  }
}

class TrayPanelStatusRefresher {
  constructor(isVisible, refreshFilesStatus, refreshDataDiskStatus) {
    this.isVisible = isVisible;
    this.refreshFilesStatus = refreshFilesStatus;
    this.refreshDataDiskStatus = refreshDataDiskStatus;
  }

  refreshFilesIfVisible() {
    if (!this.isVisible()) return false;
    Promise.resolve().then(() => this.refreshFilesStatus()).catch(() => undefined);
    return true;
  }

  refreshDataDiskIfVisible() {
    if (!this.isVisible()) return false;
    Promise.resolve().then(() => this.refreshDataDiskStatus()).catch(() => undefined);
    return true;
  }
}

module.exports = { DockerContainerPoller, TrayMenu, TrayPanelStatusRefresher };
