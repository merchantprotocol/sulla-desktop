// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Normalizes link targets while keeping rendered anchors inside the supported URL schemes. */
export class LinkTargetPolicy {
  normalize(value: string): string | null {
    const target = value.trim();
    if (!target || /[\u0000-\u001F\u007F]/.test(target) || target.includes('\\')) return null;
    if (target.startsWith('#')) return target.length > 1 ? target : null;

    const candidate = /^www\./i.test(target) ? `https://${target}` : target;
    const scheme = /^([a-z][a-z\d+.-]*):/i.exec(candidate)?.[1]?.toLowerCase();
    if (scheme) {
      if (scheme !== 'http' && scheme !== 'https' && scheme !== 'mailto') return null;
      try {
        const parsed = new URL(candidate);
        if ((scheme === 'http' || scheme === 'https') && !parsed.hostname) return null;
        if (scheme === 'mailto' && !parsed.pathname) return null;
        return scheme === 'mailto' ? candidate : parsed.toString();
      } catch {
        return null;
      }
    }

    if (candidate.startsWith('/') || !this.isSafeRelativePath(candidate)) return null;
    return candidate;
  }

  isExternal(value: string): boolean {
    const target = this.normalize(value);
    return Boolean(target && /^(?:https?:\/\/|mailto:)/i.test(target));
  }

  private isSafeRelativePath(target: string): boolean {
    const path = target.split(/[?#]/, 1)[0];
    if (!path) return false;
    return path.split('/').every(segment => {
      if (!segment) return false;
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        return false;
      }
      if (!decoded || /[\\/\u0000-\u001F\u007F]/.test(decoded)) return false;
      return (decoded !== '.' && decoded !== '..') || segment === decoded;
    });
  }
}
