// SPDX-License-Identifier: GPL-2.0-or-later
// Panel entry: builds the SDK client over window.sullaPlugin and starts the drawer.
// ../vendor/sulla-plugin-sdk.js is the SDK bundled by scripts/build.mjs (not committed).
import { SullaPluginClient } from '../vendor/sulla-plugin-sdk.js';
import { DrawerApp } from './DrawerApp.js';

if (window.sullaPlugin) {
  const app = new DrawerApp(SullaPluginClient.fromWindow(), document);
  app.start();
  window.addEventListener('pagehide', () => app.dispose(), { once: true });
} else {
  document.getElementById('cd-panel').textContent = 'Open this panel inside Sulla Desktop.';
}
