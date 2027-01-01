// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CustomScheme, Protocol } from 'electron';

export class PrivilegedSchemeRegistry {
  public static readonly DEFAULT_SCHEMES: readonly CustomScheme[] = Object.freeze([
    Object.freeze({
      scheme:     'app',
      privileges: Object.freeze({
        secure:   true,
        standard: true,
      }),
    }),
    Object.freeze({
      scheme:     'sulla-files-media',
      privileges: Object.freeze({
        secure:          true,
        standard:        true,
        supportFetchAPI: true,
        stream:          true,
      }),
    }),
    Object.freeze({
      scheme:     'sulla-files-preview',
      privileges: Object.freeze({
        secure:          true,
        standard:        true,
        supportFetchAPI: true,
        corsEnabled:     true,
      }),
    }),
    Object.freeze({
      scheme:     'sulla-sheet',
      privileges: Object.freeze({
        secure:          true,
        standard:        true,
        supportFetchAPI: true,
        corsEnabled:     true,
      }),
    }),
    Object.freeze({
      scheme:     'x-sulla-extension',
      privileges: Object.freeze({
        standard:            true,
        secure:              true,
        bypassCSP:           true,
        allowServiceWorkers: true,
        supportFetchAPI:     true,
        corsEnabled:         true,
      }),
    }),
  ]);

  public static readonly INTERNAL_PROTOCOL_PREFIXES: readonly string[] = Object.freeze(
    PrivilegedSchemeRegistry.DEFAULT_SCHEMES.map((entry) => `${ entry.scheme }://`),
  );

  public static isInternalProtocolUrl(url: string): boolean {
    const normalized = url.toLowerCase();

    return PrivilegedSchemeRegistry.INTERNAL_PROTOCOL_PREFIXES.some((prefix) => normalized.startsWith(prefix));
  }

  private registered = false;

  constructor(
    private readonly protocol: Pick<Protocol, 'registerSchemesAsPrivileged'>,
    private readonly schemes: readonly CustomScheme[] = PrivilegedSchemeRegistry.DEFAULT_SCHEMES,
  ) {}

  public getSchemes(): readonly CustomScheme[] {
    return this.schemes;
  }

  public register(): void {
    if (this.registered) {
      return;
    }

    this.registered = true;
    this.protocol.registerSchemesAsPrivileged(
      this.schemes.map((entry) => ({
        scheme:     entry.scheme,
        privileges: entry.privileges ? { ...entry.privileges } : undefined,
      })),
    );
  }
}
