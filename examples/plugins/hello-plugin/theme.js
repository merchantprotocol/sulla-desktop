// SPDX-License-Identifier: GPL-2.0-or-later
// Applies the host theme (theme.tokens) to this page and keeps it in sync.
// theme.tokens needs no permission.
export class ThemeBinder {
  constructor(bridge, root = document.documentElement) {
    this.bridge = bridge;
    this.root = root;
  }

  async start() {
    this.bridge.subscribe('theme', theme => this.apply(theme));
    this.apply(await this.bridge.request('theme.tokens'));
  }

  apply(theme) {
    if (!theme || typeof theme !== 'object') return;
    for (const [name, value] of Object.entries(theme.tokens ?? {})) {
      this.root.style.setProperty(name.startsWith('--') ? name : `--${ name }`, String(value));
    }
    this.root.dataset.theme = theme.mode === 'dark' ? 'dark' : 'light';
    this.root.style.colorScheme = this.root.dataset.theme;
  }
}
