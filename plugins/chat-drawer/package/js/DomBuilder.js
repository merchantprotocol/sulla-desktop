// SPDX-License-Identifier: GPL-2.0-or-later
// Builds DOM nodes from host data with text nodes only; it never parses HTML strings, since chat data
// (titles, summaries, file names) is untrusted text.
export class DomBuilder {
  constructor(doc) {
    this.doc = doc;
  }

  /**
   * el('button', { className: 'x', type: 'button', title: 'Hi', dataset: { id }, on: { click } }, 'text', child)
   * Strings in children become text nodes; null/false children are skipped.
   */
  el(tag, props = {}, ...children) {
    const node = this.doc.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'className') node.className = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key === 'on') for (const [event, handler] of Object.entries(value)) node.addEventListener(event, handler);
      else if (key === 'hidden' || key === 'disabled' || key === 'open') node[key] = Boolean(value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    this.append(node, children);
    return node;
  }

  text(value) {
    return this.doc.createTextNode(String(value ?? ''));
  }

  append(node, children) {
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(typeof child === 'string' || typeof child === 'number' ? this.text(child) : child);
    }
    return node;
  }
}
