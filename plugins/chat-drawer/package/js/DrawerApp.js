// SPDX-License-Identifier: GPL-2.0-or-later
// The Chat Drawer plugin shell: the tab bar (with counts), the active tab's panel, the theme,
// and reloading everything when the user switches chats. Every read goes through the SDK
// client it is given; nothing here reaches app internals.
import { AgentsTab } from './AgentsTab.js';
import { ArtifactsTab } from './ArtifactsTab.js';
import { DecisionsTab } from './DecisionsTab.js';
import { DomBuilder } from './DomBuilder.js';
import { FilesTab } from './FilesTab.js';
import { NavigationService } from './NavigationService.js';
import { NoticeBar } from './NoticeBar.js';
import { ResultsTab } from './ResultsTab.js';
import { ThemeController } from './ThemeController.js';
import { TimeText } from './TimeText.js';

export class DrawerApp {
  static DEFAULT_TAB = 'sulla';

  /**
   * @param client SullaPluginClient (the SDK); tests pass one over a fake transport
   * @param doc    the panel's document
   * @param time   TimeText (injectable clock)
   */
  constructor(client, doc, time = new TimeText()) {
    this.client = client;
    this.doc = doc;
    this.dom = new DomBuilder(doc);
    this.tabBar = doc.getElementById('cd-tabs');
    this.panel = doc.getElementById('cd-panel');
    this.notice = new NoticeBar(doc.getElementById('cd-notice'));
    this.nav = new NavigationService(client.navigate, this.notice);
    this.theme = new ThemeController(client.theme, doc.documentElement);
    this.selected = DrawerApp.DEFAULT_TAB;
    this.stopThread = null;

    const shared = { revocations: listener => client.onRevoked(listener), dom: this.dom, nav: this.nav, time };
    this.decisions = new DecisionsTab({ ...shared, collection: client.chat.decisions });
    this.agents = new AgentsTab({ ...shared, collection: client.chat.agents }, {
      count: () => this.decisions.openCount(),
      open:  () => this.select('for-you'),
    });
    this.tabs = [
      this.agents,
      new ResultsTab({ ...shared, collection: client.chat.results }),
      this.decisions,
      new FilesTab({ ...shared, collection: client.chat.files }),
      new ArtifactsTab({ ...shared, collection: client.chat.artifacts }),
    ];
  }

  start() {
    this.theme.start();
    for (const tab of this.tabs) {
      tab.onChange(() => this.render());
      tab.start();
    }
    this.stopThread = this.client.host.onThreadChanged(() => this.reload());
    this.render();
  }

  /** The active chat changed: every tab reads its snapshot again. */
  reload() {
    this.notice.clear();
    for (const tab of this.tabs) tab.reload();
  }

  select(id) {
    const tab = this.tab(id);
    if (!tab || !tab.visible()) return;
    this.selected = id;
    this.notice.clear();
    this.render();
  }

  tab(id) {
    return this.tabs.find(tab => tab.id === id) ?? null;
  }

  visibleTabs() {
    return this.tabs.filter(tab => tab.visible());
  }

  selectedTab() {
    const tab = this.tab(this.selected);
    if (tab?.visible()) return tab;
    // The selected tab disappeared (e.g. the last artifact went away): fall back to Sulla.
    this.selected = DrawerApp.DEFAULT_TAB;
    return this.agents;
  }

  render() {
    const current = this.selectedTab();
    this.tabBar.replaceChildren(...this.visibleTabs().map(tab => this.renderTab(tab, tab === current)));
    this.panel.setAttribute('aria-label', current.label);
    this.panel.dataset.tab = current.id;
    current.render(this.panel);
  }

  renderTab(tab, selected) {
    const d = this.dom;
    const badge = tab.badge();
    const attention = typeof tab.attention === 'function' && tab.attention();
    return d.el('button', {
      type: 'button', role: 'tab', className: `sdk-tab${ attention ? ' sdk-attention' : '' }`,
      'aria-selected': String(selected), dataset: { tab: tab.id, state: tab.state },
      on: { click: () => this.select(tab.id) },
    },
    tab.label,
    badge ? d.el('span', { className: `sdk-badge sdk-badge-${ badge.tone }`, dataset: { count: badge.text } }, badge.text) : null,
    !badge && tab.pulse() ? d.el('span', { className: 'sdk-pulse', 'aria-label': 'working' }) : null);
  }

  dispose() {
    this.stopThread?.();
    this.stopThread = null;
    this.theme.dispose();
    for (const tab of this.tabs) tab.dispose();
    this.client.dispose();
  }
}
