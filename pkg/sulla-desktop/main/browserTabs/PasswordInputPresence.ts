// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Isolated-world password probe covering the document and reachable open shadow roots. */
export class PasswordInputPresence {
  static source(): string {
    return `({${ Function.prototype.toString.call(this.hasPasswordInput).replace(/^static /, '') }}).hasPasswordInput`;
  }

  private static hasPasswordInput(): boolean {
    const roots: ParentNode[] = [document];
    for (const root of roots) {
      if (root.querySelector('input[type="password" i]')) return true;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const element = node as Element;
        if (element.shadowRoot) roots.push(element.shadowRoot);
      }
    }
    return false;
  }
}
