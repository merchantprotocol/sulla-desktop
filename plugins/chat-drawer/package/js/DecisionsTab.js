// SPDX-License-Identifier: GPL-2.0-or-later
// "For You" tab: questions and approvals waiting on the user. Read-only by design: the only
// action is "Open card", which asks Sulla to show the real card (navigate.toDecision). The
// plugin has no way to answer, approve, deny or dismiss; the user does that in Sulla.
import { TabController } from './TabController.js';

const KIND = { question: 'Question', approval: 'Approval' };
const STATUS = { answered: 'Answered', dismissed: 'Dismissed', expired: 'Expired' };

export class DecisionsTab extends TabController {
  constructor(options) {
    super({ ...options, id: 'for-you', label: 'For You', topic: 'chat.decisions', what: 'your requests' });
  }

  normalize(data) {
    const items = Array.isArray(data?.items) ? data.items.filter(item => item && typeof item.id === 'string') : [];
    const listed = items.filter(item => item.status === 'open').length;
    // The host's count covers requests the list may not carry; never show fewer than we list.
    const open = Number.isInteger(data?.open) && data.open >= 0 ? Math.max(data.open, listed) : listed;
    return { open, items };
  }

  count() { return this.data.items.length }

  openCount() { return this.data.open }

  openItems() { return this.time.newestFirst(this.data.items.filter(item => item.status === 'open'), 'createdAt') }

  handledItems() { return this.time.newestFirst(this.data.items.filter(item => item.status !== 'open'), 'createdAt') }

  badge() { return this.data.open ? { text: String(this.data.open), tone: 'you' } : null }

  attention() { return this.data.open > 0 }

  emptyText() { return 'No active requests in this chat.' }

  renderState() {
    if (this.state === 'ready' && !this.data.open && !this.count()) {
      const d = this.dom;
      return d.el('div', { className: 'cd-empty fy-empty' }, d.el('b', {}, 'You’re all caught up'), d.el('p', {}, this.emptyText()));
    }
    return super.renderState();
  }

  renderItems() {
    const d = this.dom;
    const open = this.openItems();
    const handled = this.handledItems();
    return d.el('section', { className: 'fy', 'aria-label': 'For You' },
      this.data.open
        ? d.el('section', { className: 'wy', 'aria-label': 'Waiting on you' },
          d.el('h3', { className: 'wy-sec' }, 'Waiting on you ', d.el('span', { className: 'wy-n', dataset: { count: String(this.data.open) } }, String(this.data.open))),
          open.length ? d.el('ul', { className: 'wy-list' }, open.map(item => this.renderItem(item))) : d.el('p', { className: 'cd-muted' }, 'Open For You in Sulla to see them.'))
        : d.el('div', { className: 'cd-empty fy-empty' }, d.el('b', {}, 'You’re all caught up'), d.el('p', {}, this.emptyText())),
      handled.length
        ? d.el('details', { className: 'fy-handled' },
          d.el('summary', {}, `Recently handled · ${ handled.length }`),
          d.el('ul', { className: 'wy-list wy-list-muted' }, handled.map(item => this.renderItem(item))))
        : null);
  }

  renderItem(item) {
    const d = this.dom;
    const title = item.title || KIND[item.kind] || 'Request';
    return d.el('li', { className: 'wy-i', dataset: { decisionId: item.id } },
      d.el('div', { className: 'wy-content' },
        d.el('div', { className: 'wy-k' }, item.status === 'open' ? (KIND[item.kind] ?? 'Request') : (STATUS[item.status] ?? String(item.status)),
          d.el('span', { className: 'wy-age' }, this.time.age(item.createdAt))),
        d.el('b', { className: 'wy-t', title }, title)),
      d.el('button', {
        type: 'button', className: 'wy-jump', dataset: { action: 'open-card' },
        'aria-label': `Open ${ title } in Sulla`, on: { click: () => this.nav.toDecision(item.id) },
      }, 'Open card'));
  }
}
