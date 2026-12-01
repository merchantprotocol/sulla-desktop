// SPDX-License-Identifier: GPL-2.0-or-later
// "Files" tab: the active chat's files. Clicking one asks Sulla to open it (navigate.toFile).
import { TabController } from './TabController.js';

export class FilesTab extends TabController {
  constructor(options) {
    super({ ...options, id: 'files', label: 'Files', topic: 'chat.files', what: 'this chat\'s files' });
  }

  normalize(data) {
    return Array.isArray(data) ? data.filter(item => item && typeof item.id === 'string') : [];
  }

  emptyText() { return 'No files in this chat yet.' }

  renderItems() {
    const d = this.dom;
    const files = this.time.newestFirst(this.data, 'updatedAt');
    return d.el('section', { className: 'cd-section', 'aria-label': 'Files in this chat' },
      d.el('ul', { className: 'cd-list cd-open-list' }, files.map(file => d.el('li', { dataset: { fileId: file.id } },
        d.el('button', { type: 'button', className: 'cd-open', title: `Open ${ file.name }`, on: { click: () => this.nav.toFile(file.id) } },
          d.el('span', { className: 'cd-open-name' }, file.name || 'Untitled'),
          d.el('span', { className: 'cd-open-meta' }, this.meta(file)))))));
  }

  meta(file) {
    return [file.kind, this.size(file.size), this.time.age(file.updatedAt)].filter(Boolean).join(' · ');
  }

  size(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${ bytes } B`;
    const units = ['KB', 'MB', 'GB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    return `${ value < 10 ? value.toFixed(1) : Math.round(value) } ${ units[unit] }`;
  }
}
