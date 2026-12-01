// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" tab: the agents working in this chat, each with its status and last check-in.
// Read-only: no message, stop or nudge controls (those stay in the built-in drawer).
import { TabController } from './TabController.js';

const STATUS_TEXT = { running: 'Running', parked: 'Parked', blocked: 'Blocked', done: 'Done', failed: 'Failed', stopped: 'Stopped' };

export class AgentsTab extends TabController {
  /** Statuses that still count as in progress (everything else is finished). */
  static LIVE_STATUSES = Object.freeze(['running', 'blocked', 'parked']);

  /** @param forYou { count(): number, open(): void } — the For You tab's open count and a way to show it */
  constructor(options, forYou) {
    super({ ...options, id: 'sulla', label: 'Sulla', topic: 'chat.agents', what: 'the agents' });
    this.forYou = forYou;
    this.expanded = new Set();
  }

  normalize(data) {
    return Array.isArray(data) ? data.filter(row => row && typeof row.id === 'string') : [];
  }

  badge() { return null }

  pulse() { return this.data.some(row => row.status === 'running') }

  emptyText() { return 'Nothing running in this chat.' }

  live() { return this.data.filter(row => AgentsTab.LIVE_STATUSES.includes(row.status)) }

  finished() { return this.data.filter(row => !AgentsTab.LIVE_STATUSES.includes(row.status)) }

  /** "Needs you · 2 running · 1 done" — the one line the built-in drawer leads with. */
  summary() {
    const count = status => this.data.filter(row => row.status === status).length;
    const blocked = count('blocked');
    const running = count('running');
    const parts = [];
    if (running) parts.push(`${ running } running`);
    if (count('parked')) parts.push(`${ count('parked') } parked`);
    const done = this.finished().length;
    if (done) parts.push(`${ done } finished`);
    if (blocked) return { state: 'you', lead: `${ blocked } blocked`, parts };
    if (running) return { state: 'working', lead: 'Working', parts };
    return { state: 'quiet', lead: this.live().length ? 'Waiting' : 'All finished', parts };
  }

  toggle(id) {
    if (this.expanded.has(id)) this.expanded.delete(id);
    else this.expanded.add(id);
    this.setState(this.state);
  }

  render(panel) {
    // The For You shortcut shows in every state, like the built-in drawer.
    const d = this.dom;
    const open = this.forYou.count();
    const shortcut = open
      ? d.el('button', { type: 'button', className: 'ln-for-you', on: { click: () => this.forYou.open() } },
        `${ open } ${ open === 1 ? 'request' : 'requests' } in For You`)
      : null;
    panel.replaceChildren(d.el('div', { className: 'ln' }, this.state === 'ready' && this.count() ? this.renderSummary() : null, shortcut, this.renderState()));
  }

  renderSummary() {
    const d = this.dom;
    const { state, lead, parts } = this.summary();
    return d.el('p', { className: `ln-sum ln-sum-${ state }` },
      d.el('span', { className: 'ln-sum-dot', 'aria-hidden': 'true' }),
      d.el('b', {}, lead),
      parts.map(part => [d.el('span', { className: 'ln-sum-sep' }, '·'), part]));
  }

  renderItems() {
    const d = this.dom;
    const live = this.live();
    const finished = this.finished();
    return d.el('div', { className: 'ln-list' },
      live.map(row => this.renderRow(row)),
      finished.length
        ? d.el('details', { className: 'ln-fin', open: !live.length },
          d.el('summary', {}, `Finished · ${ finished.length }`),
          finished.map(row => this.renderRow(row)))
        : null);
  }

  renderRow(row) {
    const d = this.dom;
    const open = this.expanded.has(row.id);
    const step = row.blockers?.length ? `Blocked: ${ row.blockers.join('; ') }` : (row.lastCheckin?.summary || STATUS_TEXT[row.status] || row.status);
    const checkinAge = this.time.age(row.lastCheckin?.at);
    return d.el('div', { className: `ln-row ln-agent ln-${ row.status }${ open ? ' ln-open' : '' }`, dataset: { agentId: row.id } },
      d.el('span', { className: `ln-av${ row.status === 'running' ? ' ln-spin' : '' }`, title: row.agent || 'agent' }, this.initials(row)),
      d.el('div', { className: 'ln-main' },
        d.el('div', { className: 'ln-l1' },
          d.el('b', { className: 'ln-task', title: row.label || row.agent }, row.label || row.agent || 'Agent'),
          d.el('span', { className: `ln-status ln-status-${ row.status }` }, STATUS_TEXT[row.status] ?? String(row.status)),
          checkinAge ? d.el('span', { className: 'ln-time' }, checkinAge) : null,
          d.el('button', {
            type: 'button', className: 'ln-chev', 'aria-expanded': String(open),
            'aria-label': open ? 'Hide details' : 'Show details', on: { click: () => this.toggle(row.id) },
          }, '▸')),
        d.el('div', { className: 'ln-l2' }, d.el('span', { className: 'ln-step', title: step }, step)),
        open ? this.renderDetails(row) : null,
        row.messageId ? this.jumpButton('View in chat', `View ${ row.label || row.agent } in the chat`, () => this.nav.toMessage(row.messageId)) : null));
  }

  renderDetails(row) {
    const d = this.dom;
    const pairs = [['Agent', row.agent || 'agent'], ['Task', row.label], ['Status', STATUS_TEXT[row.status] ?? row.status]];
    if (row.lastCheckin?.summary) pairs.push(['Check-in', `${ row.lastCheckin.summary }${ row.lastCheckin.at ? ` · ${ this.time.age(row.lastCheckin.at) } ago` : '' }`]);
    if (row.blockers?.length) pairs.push(['Blockers', row.blockers.join('; ')]);
    return d.el('dl', { className: 'ln-more' }, pairs.filter(([, value]) => value).map(([key, value]) => [d.el('dt', {}, key), d.el('dd', {}, value)]));
  }

  initials(row) {
    const words = String(row.agent || row.label || 'A').split(/[\s\-_.]+/).filter(Boolean);
    return words.slice(0, 2).map(word => word[0].toUpperCase()).join('') || 'A';
  }
}
