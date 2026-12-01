// SPDX-License-Identifier: GPL-2.0-or-later
// Hello Plugin side panel: lists the active chat's agents and keeps the list live.
//
// This file talks to the raw bridge (window.sullaPlugin) so the starter runs with no
// build step. With a bundler, @sulla/plugin-sdk gives you the same calls typed:
//   const sulla = SullaPluginClient.fromWindow();
//   sulla.chat.agents.watch(rows => render(rows));
import { ThemeBinder } from './theme.js';

class HelloPanel {
  constructor(bridge, doc) {
    this.bridge = bridge;
    this.doc = doc;
    this.list = doc.getElementById('agents');
    this.summary = doc.getElementById('summary');
    this.error = doc.getElementById('error');
    this.showFinished = true;
    this.rows = [];
  }

  async start() {
    await new ThemeBinder(this.bridge).start().catch(error => this.fail(error));
    this.showFinished = (await this.bridge.request('storage.get', { key: 'showFinished' }).catch(() => undefined)) !== false;

    // Live updates: the host pushes the full AgentRow[] whenever it changes.
    this.bridge.subscribe('chat.agents', rows => this.render(rows));
    // The user switched chats: reload the snapshot for the new active chat.
    this.bridge.subscribe('host.thread', () => this.load());
    await this.load();
  }

  async load() {
    try {
      this.render(await this.bridge.request('chat.agents.list'));
    } catch (error) {
      this.fail(error);
    }
  }

  render(rows) {
    this.rows = Array.isArray(rows) ? rows : [];
    this.error.hidden = true;
    const visible = this.rows.filter(row => this.showFinished || !['done', 'stopped'].includes(row.status));
    const running = this.rows.filter(row => row.status === 'running').length;
    this.summary.textContent = this.rows.length
      ? `${ this.rows.length } agent${ this.rows.length === 1 ? '' : 's' }, ${ running } running`
      : 'No agents in this chat yet.';
    this.list.replaceChildren(...visible.map(row => this.item(row)));
  }

  item(row) {
    const li = this.doc.createElement('li');
    const line = this.doc.createElement('div');
    line.className = 'row';
    const label = this.doc.createElement('span');
    label.className = 'label';
    label.textContent = row.label || row.agent;
    label.title = row.agent;
    const status = this.doc.createElement('span');
    status.className = `status ${ row.status }`;
    status.textContent = row.status;
    const jump = this.doc.createElement('button');
    jump.textContent = 'Jump';
    jump.disabled = !row.messageId;
    jump.title = row.messageId ? 'Scroll the chat to this agent' : 'No message to jump to';
    jump.addEventListener('click', () => this.jump(row.messageId));
    line.append(label, status, jump);
    li.append(line);

    const note = row.blockers?.length ? `Blocked: ${ row.blockers.join('; ') }` : row.lastCheckin?.summary;
    if (note) {
      const checkin = this.doc.createElement('div');
      checkin.className = 'checkin muted';
      checkin.textContent = note;
      li.append(checkin);
    }
    return li;
  }

  async jump(messageId) {
    try {
      await this.bridge.request('navigate.toMessage', { messageId });
    } catch (error) {
      this.fail(error);
    }
  }

  fail(error) {
    const code = error?.code ?? String(error?.message ?? error).split(':')[0];
    this.error.hidden = false;
    this.error.textContent = code === 'permission_denied'
      ? 'Sulla has not granted this plugin access to the chat\'s agents. Check Settings › Plugins.'
      : `Could not load agents: ${ error?.message ?? error }`;
  }
}

if (window.sullaPlugin) {
  new HelloPanel(window.sullaPlugin, document).start();
} else {
  document.getElementById('summary').textContent = 'Open this page inside Sulla Desktop.';
}
