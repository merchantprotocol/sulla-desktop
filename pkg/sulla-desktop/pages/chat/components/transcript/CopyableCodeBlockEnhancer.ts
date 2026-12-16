// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

const SVG_NS = 'http://www.w3.org/2000/svg';
const COPIED_RESET_MS = 1800;

/**
 * Adds an explicit Copy button to every fenced/HTML <pre> block and standalone
 * runnable command paragraph so copy-pasteable commands and snippets are
 * one-click copyable without polluting raw text selection.
 */
export class CopyableCodeBlockEnhancer {
  private readonly copiedUntil = new Map<number, number>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  enhance(root: ParentNode): void {
    let blockIndex = 0;

    for (const pre of Array.from(root.querySelectorAll('pre'))) {
      if (pre.closest('.sulla-code-block')) continue;
      if (pre.parentElement?.closest('pre')) continue;

      const index = blockIndex++;
      const lang = this.detectLanguage(pre);
      this.wrapCodeBlock(pre, index, lang);
    }

    for (const paragraph of Array.from(root.querySelectorAll('p'))) {
      if (paragraph.closest('.sulla-cmd-block, .sulla-code-block, pre, table, blockquote')) continue;
      if (!this.isStandaloneCommandParagraph(paragraph)) continue;

      const index = blockIndex++;
      this.wrapCommandParagraph(paragraph, index);
    }
  }

  handleClick(event: Event): boolean {
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>('button.sulla-code-copy[data-sulla-copy-btn]');
    if (!button) return false;

    const container = button.closest<HTMLElement>('.sulla-code-block, .sulla-cmd-block');
    if (!container) return false;

    const source = container.querySelector('pre code')
      ?? container.querySelector('pre')
      ?? container.querySelector('p code');
    if (!source) return false;

    const text = (source.textContent ?? '').replace(/\n$/, '');
    if (!text) return false;

    const index = Number(container.dataset.sullaCodeIndex);
    void this.copyAndNotify(text, Number.isFinite(index) ? index : -1, button);
    return true;
  }

  dispose(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.copiedUntil.clear();
  }

  private detectLanguage(pre: HTMLPreElement): string {
    const code = pre.querySelector('code');
    const className = code?.className ?? pre.className ?? '';
    const match = /\blanguage-([a-z0-9_+.#-]+)\b/i.exec(className);
    return match?.[1] ? match[1].toLowerCase() : 'snippet';
  }

  private isStandaloneCommandParagraph(paragraph: HTMLParagraphElement): boolean {
    const significant = Array.from(paragraph.childNodes).filter(
      node => node.nodeType !== Node.TEXT_NODE || (node.textContent ?? '').trim().length > 0,
    );
    if (significant.length !== 1) return false;
    const only = significant[0];
    if (!(only instanceof HTMLElement) || only.tagName !== 'CODE') return false;
    const text = (only.textContent ?? '').trim();
    if (text.length < 12 || /^<[^>]+>/.test(text)) return false;
    return /[\s/=-]|^[a-z0-9_.-]+:/i.test(text);
  }

  private wrapCodeBlock(pre: HTMLPreElement, index: number, lang: string): void {
    const parent = pre.parentNode;
    if (!parent) return;
    const doc = pre.ownerDocument;

    const wrapper = doc.createElement('div');
    wrapper.className = 'sulla-code-block';
    wrapper.dataset.sullaCodeIndex = String(index);

    const head = doc.createElement('div');
    head.className = 'sulla-code-head';

    const label = doc.createElement('span');
    label.className = 'sulla-code-lang';
    label.textContent = lang;

    const copied = (this.copiedUntil.get(index) ?? 0) > Date.now();
    const button = this.createCopyButton(doc, `Copy ${ lang } block`, copied);

    head.appendChild(label);
    head.appendChild(button);

    parent.insertBefore(wrapper, pre);
    wrapper.appendChild(head);
    wrapper.appendChild(pre);
  }

  private wrapCommandParagraph(paragraph: HTMLParagraphElement, index: number): void {
    const parent = paragraph.parentNode;
    if (!parent) return;
    const doc = paragraph.ownerDocument;

    const wrapper = doc.createElement('div');
    wrapper.className = 'sulla-cmd-block';
    wrapper.dataset.sullaCodeIndex = String(index);

    const copied = (this.copiedUntil.get(index) ?? 0) > Date.now();
    const button = this.createCopyButton(doc, 'Copy command', copied);

    parent.insertBefore(wrapper, paragraph);
    wrapper.appendChild(paragraph);
    wrapper.appendChild(button);
  }

  private createCopyButton(doc: Document, ariaLabel: string, copied: boolean): HTMLButtonElement {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'sulla-code-copy';
    button.dataset.sullaCopyBtn = 'true';
    button.setAttribute('aria-label', ariaLabel);
    this.setButtonState(button, copied);
    return button;
  }

  private setButtonState(button: HTMLButtonElement, copied: boolean): void {
    const doc = button.ownerDocument;
    if (copied) button.dataset.copied = 'true';
    else delete button.dataset.copied;

    while (button.firstChild) button.removeChild(button.firstChild);
    button.appendChild(this.createIconSvg(doc, copied));

    const label = doc.createElement('span');
    label.textContent = copied ? 'Copied' : 'Copy';
    button.appendChild(label);
  }

  private createIconSvg(doc: Document, copied: boolean): SVGSVGElement {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    if (copied) {
      const check = doc.createElementNS(SVG_NS, 'path');
      check.setAttribute('d', 'M3.5 8.5L6.5 11.5L12.5 4.5');
      svg.appendChild(check);
    } else {
      const rect = doc.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('x', '5.5');
      rect.setAttribute('y', '5.5');
      rect.setAttribute('width', '8');
      rect.setAttribute('height', '8');
      rect.setAttribute('rx', '1.5');
      const back = doc.createElementNS(SVG_NS, 'path');
      back.setAttribute('d', 'M10.5 3.5H4A1.5 1.5 0 0 0 2.5 5V11.5');
      svg.appendChild(rect);
      svg.appendChild(back);
    }
    return svg;
  }

  private async copyAndNotify(text: string, index: number, button: HTMLButtonElement): Promise<void> {
    const ok = await this.writeToClipboard(text, button.ownerDocument);
    if (!ok) return;

    if (index >= 0) this.copiedUntil.set(index, Date.now() + COPIED_RESET_MS);
    this.setButtonState(button, true);

    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (index >= 0 && (this.copiedUntil.get(index) ?? 0) <= Date.now()) {
        this.copiedUntil.delete(index);
      }
      if (button.isConnected) this.setButtonState(button, false);
    }, COPIED_RESET_MS);
    this.timers.add(timer);
  }

  private async writeToClipboard(text: string, doc: Document): Promise<boolean> {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall through to execCommand fallback below.
    }
    try {
      const target = doc.body ?? doc.documentElement;
      if (!target || typeof doc.execCommand !== 'function') return false;
      const textarea = doc.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', 'true');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      textarea.style.pointerEvents = 'none';
      target.appendChild(textarea);
      textarea.select();
      const copied = doc.execCommand('copy');
      target.removeChild(textarea);
      return copied;
    } catch {
      return false;
    }
  }
}
