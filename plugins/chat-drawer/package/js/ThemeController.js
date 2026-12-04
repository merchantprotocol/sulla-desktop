// SPDX-License-Identifier: GPL-2.0-or-later
// Follows the host theme: copies theme.tokens onto the page as CSS variables and keeps
// them live from the `theme` topic. Bright/light unless the host says dark.
export class ThemeController {
  /**
   * @param theme the SDK's ThemeApi (client.theme)
   * @param root  document.documentElement
   */
  constructor(theme, root) {
    this.theme = theme;
    this.root = root;
    this.stop = null;
  }

  start() {
    this.setMode('light');
    this.stop = this.theme.watch(value => this.apply(value), () => this.setMode('light'));
  }

  apply(value) {
    if (!value || typeof value !== 'object') return;
    for (const [name, token] of Object.entries(value.tokens ?? {})) {
      if (typeof token !== 'string') continue;
      this.root.style.setProperty(name.startsWith('--') ? name : `--${ name }`, token);
    }
    this.setMode(value.mode === 'dark' ? 'dark' : 'light');
  }

  setMode(mode) {
    this.root.dataset.theme = mode;
    this.root.style.colorScheme = mode;
  }

  dispose() {
    this.stop?.();
    this.stop = null;
  }
}
