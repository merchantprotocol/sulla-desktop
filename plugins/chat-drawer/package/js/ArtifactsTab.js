// SPDX-License-Identifier: GPL-2.0-or-later
// "Artifacts" tab: shown only while the chat has artifacts (or to explain a revoked
// permission). Clicking one asks Sulla to open it in its artifact pane.
import { TabController } from './TabController.js';

export class ArtifactsTab extends TabController {
  constructor(options) {
    super({ ...options, id: 'artifacts', label: 'Artifacts', topic: 'chat.artifacts', what: 'this chat\'s artifacts' });
  }

  normalize(data) {
    return Array.isArray(data) ? data.filter(item => item && typeof item.id === 'string') : [];
  }

  visible() { return this.count() > 0 || this.state === 'revoked' }

  emptyText() { return 'No artifacts in this chat yet.' }

  renderItems() {
    const d = this.dom;
    return d.el('section', { className: 'cd-section', 'aria-label': 'Artifacts in this chat' },
      d.el('ul', { className: 'cd-list cd-open-list' }, this.time.newestFirst(this.data, 'updatedAt').map(item => d.el('li', { dataset: { artifactId: item.id } },
        d.el('button', { type: 'button', className: 'cd-open', title: `Open ${ item.title }`, on: { click: () => this.nav.toArtifact(item.id) } },
          d.el('span', { className: 'cd-open-name' }, item.title || 'Artifact'),
          d.el('span', { className: 'cd-open-meta' }, item.kind || ''))))));
  }
}
