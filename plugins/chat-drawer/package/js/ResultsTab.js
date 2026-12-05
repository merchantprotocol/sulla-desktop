// SPDX-License-Identifier: GPL-2.0-or-later
// "Results" tab: work returned in this chat, newest first, each with a jump to its message.
import { TabController } from './TabController.js';

export class ResultsTab extends TabController {
  constructor(options) {
    super({ ...options, id: 'results', label: 'Results', topic: 'chat.results', what: 'the results' });
  }

  normalize(data) {
    return Array.isArray(data) ? data.filter(item => item && typeof item.id === 'string') : [];
  }

  emptyText() { return 'No results in this chat yet.' }

  renderItems() {
    const d = this.dom;
    const items = this.time.newestFirst(this.data, 'at');
    return d.el('section', { className: 'cd-section', 'aria-label': 'Results from this chat' },
      d.el('p', { className: 'cd-muted' }, `Latest returned work · ${ items.length } ${ items.length === 1 ? 'report' : 'reports' }`),
      d.el('ul', { className: 'cd-list' }, items.map(item => d.el('li', { className: 'cd-item', dataset: { resultId: item.id } },
        d.el('div', { className: 'cd-item-main' },
          d.el('div', { className: 'cd-item-k' }, item.status ? String(item.status) : 'Result', d.el('span', { className: 'cd-age' }, this.time.age(item.at))),
          d.el('b', { className: 'cd-item-t' }, item.title || 'Result'),
          item.summary ? d.el('span', { className: 'cd-item-m' }, item.summary) : null),
        item.messageId ? this.jumpButton('View in chat', `View ${ item.title || 'result' } in the chat`, () => this.nav.toMessage(item.messageId)) : null))));
  }
}
