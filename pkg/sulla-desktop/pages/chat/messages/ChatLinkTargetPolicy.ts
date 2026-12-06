// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Applies the shared navigation policy after chat markup has been sanitized.
 * Only absolute HTTP(S) anchors and image-map areas are routed to a new tab;
 * author-supplied browsing-context attributes never control the renderer.
 */
export class ChatLinkTargetPolicy {
  apply(fragment: DocumentFragment): void {
    fragment.querySelectorAll('[target], [formtarget]').forEach((element) => {
      element.removeAttribute('target');
      element.removeAttribute('formtarget');
    });

    fragment.querySelectorAll('a, area').forEach((link) => {
      link.removeAttribute('rel');
    });

    fragment.querySelectorAll<HTMLAnchorElement | HTMLAreaElement>('a[href], area[href]').forEach((link) => {
      if (!this.isAbsoluteHttpUrl(link.getAttribute('href'))) return;

      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    });
  }

  private isAbsoluteHttpUrl(href: string | null): boolean {
    if (!href) return false;

    try {
      const destination = new URL(href);

      return (destination.protocol === 'http:' || destination.protocol === 'https:')
        && destination.hostname.length > 0;
    } catch {
      return false;
    }
  }
}
