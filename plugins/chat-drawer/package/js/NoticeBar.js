// SPDX-License-Identifier: GPL-2.0-or-later
// One-line status under the tabs (navigation failures). Text only.
export class NoticeBar {
  constructor(element) {
    this.element = element;
    this.clear();
  }

  show(text) {
    this.element.textContent = text;
    this.element.hidden = false;
  }

  clear() {
    this.element.textContent = '';
    this.element.hidden = true;
  }
}
