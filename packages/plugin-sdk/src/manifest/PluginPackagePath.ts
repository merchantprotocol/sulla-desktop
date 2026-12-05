// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Rules for a file path inside a plugin package: relative POSIX, no traversal, no oddities. Same rules as Desktop. */
export class PluginPackagePath {
  private static readonly SEGMENT = /^[A-Za-z0-9._@+-]+$/;

  static isSafe(value: unknown): value is string {
    if (typeof value !== 'string' || !value || value.length > 255) return false;
    if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) return false;
    return value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..' && PluginPackagePath.SEGMENT.test(segment));
  }
}
