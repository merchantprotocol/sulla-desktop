// SPDX-License-Identifier: GPL-2.0-or-later
// Hello Plugin settings page (settings_page slot). Reads and writes plugin-local storage.
import { ThemeBinder } from './theme.js';

class HelloSettings {
  constructor(bridge, doc) {
    this.bridge = bridge;
    this.checkbox = doc.getElementById('showFinished');
    this.status = doc.getElementById('status');
    this.about = doc.getElementById('about');
  }

  async start() {
    await new ThemeBinder(this.bridge).start().catch(() => {});
    const info = await this.bridge.request('host.info');
    this.about.textContent = `${ info.pluginId } ${ info.version } · protocol ${ info.protocol } · granted: ${ info.permissions.join(', ') || 'none' }`;
    this.checkbox.checked = (await this.bridge.request('storage.get', { key: 'showFinished' })) !== false;
    this.checkbox.addEventListener('change', () => this.save());
  }

  async save() {
    try {
      await this.bridge.request('storage.set', { key: 'showFinished', value: this.checkbox.checked });
      this.status.textContent = 'Saved. Reopen the panel to apply.';
    } catch (error) {
      this.status.textContent = `Not saved: ${ error?.message ?? error }`;
    }
  }
}

if (window.sullaPlugin) new HelloSettings(window.sullaPlugin, document).start().catch(error => {
  document.getElementById('status').textContent = `Could not load settings: ${ error?.message ?? error }`;
});
