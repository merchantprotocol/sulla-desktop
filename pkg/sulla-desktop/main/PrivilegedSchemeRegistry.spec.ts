// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { CustomScheme } from 'electron';
import { describe, expect, it, vi } from 'vitest';

import { PrivilegedSchemeRegistry } from './PrivilegedSchemeRegistry';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function stripJsComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

describe('PrivilegedSchemeRegistry', () => {
  // Story: Jonathon's pinned HTML dashboards served over sulla-files-preview:// can fetch sibling data.json while keeping scheme privileges tightly scoped
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/TASKS.md (live repro on efaa11235e)
  // Catches: missing or overwritten custom-scheme privilege flags, or over-privileged flags leaking onto media/preview/app schemes
  it('registers all five internal schemes in one call with exact privilege flags and security invariants', () => {
    const registerSchemesAsPrivileged = vi.fn();
    const registry = new PrivilegedSchemeRegistry({ registerSchemesAsPrivileged });

    registry.register();

    expect(registerSchemesAsPrivileged).toHaveBeenCalledTimes(1);
    const [registered] = registerSchemesAsPrivileged.mock.calls[0] as [CustomScheme[]];
    expect(registered).toEqual([
      {
        scheme:     'app',
        privileges: {
          secure:   true,
          standard: true,
        },
      },
      {
        scheme:     'sulla-files-media',
        privileges: {
          secure:          true,
          standard:        true,
          supportFetchAPI: true,
          stream:          true,
        },
      },
      {
        scheme:     'sulla-files-preview',
        privileges: {
          secure:          true,
          standard:        true,
          supportFetchAPI: true,
          corsEnabled:     true,
        },
      },
      {
        // Epic C (C7/C8): connected sheet pages load their page SDK from sulla-sheet://.
        scheme:     'sulla-sheet',
        privileges: {
          secure:          true,
          standard:        true,
          supportFetchAPI: true,
          corsEnabled:     true,
        },
      },
      {
        scheme:     'x-sulla-extension',
        privileges: {
          standard:            true,
          secure:              true,
          bypassCSP:           true,
          allowServiceWorkers: true,
          supportFetchAPI:     true,
          corsEnabled:         true,
        },
      },
    ]);

    const byScheme = new Map(registered.map((entry) => [entry.scheme, entry.privileges]));
    // Negative security invariants: media must not enable CORS, preview must not bypass CSP or allow SW, app must stay minimal.
    expect(byScheme.get('sulla-files-media')?.corsEnabled).toBeUndefined();
    expect(byScheme.get('sulla-files-media')?.bypassCSP).toBeUndefined();
    expect(byScheme.get('sulla-files-preview')?.bypassCSP).toBeUndefined();
    expect(byScheme.get('sulla-files-preview')?.allowServiceWorkers).toBeUndefined();
    // The connected-page SDK scheme must never bypass CSP, register service workers or stream.
    expect(byScheme.get('sulla-sheet')?.bypassCSP).toBeUndefined();
    expect(byScheme.get('sulla-sheet')?.allowServiceWorkers).toBeUndefined();
    expect(byScheme.get('sulla-sheet')?.stream).toBeUndefined();
    expect(byScheme.get('app')?.bypassCSP).toBeUndefined();
    expect(byScheme.get('app')?.corsEnabled).toBeUndefined();
  });

  // Story: Jonathon's privileged schemes are registered once so Electron never overwrites earlier scheme flags
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/TASKS.md (live repro on efaa11235e)
  // Catches: repeated register() calls invoking registerSchemesAsPrivileged a second time
  it('is idempotent when register() is called more than once on the same instance', () => {
    const registerSchemesAsPrivileged = vi.fn();
    const registry = new PrivilegedSchemeRegistry({ registerSchemesAsPrivileged });

    registry.register();
    registry.register();

    expect(registerSchemesAsPrivileged).toHaveBeenCalledTimes(1);
  });

  // Story: Jonathon's default scheme definitions stay immutable even if Electron mutates the array or privilege objects passed to registerSchemesAsPrivileged
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/TASKS.md (live repro on efaa11235e)
  // Catches: shared-reference mutation corrupting DEFAULT_SCHEMES across registrations
  it('passes a fresh mutable copy of schemes and privileges to Electron without exposing DEFAULT_SCHEMES to mutation', () => {
    const registerSchemesAsPrivileged = vi.fn((schemes: CustomScheme[]) => {
      const preview = schemes.find((entry) => entry.scheme === 'sulla-files-preview');
      if (preview?.privileges) {
        preview.privileges.corsEnabled = false;
        preview.privileges.bypassCSP = true;
      }
      schemes.push({ scheme: 'tampered', privileges: { secure: true } });
    });

    const firstRegistry = new PrivilegedSchemeRegistry({ registerSchemesAsPrivileged });
    firstRegistry.register();

    const previewDefault = PrivilegedSchemeRegistry.DEFAULT_SCHEMES.find((entry) => entry.scheme === 'sulla-files-preview');
    expect(previewDefault?.privileges?.corsEnabled).toBe(true);
    expect(previewDefault?.privileges?.bypassCSP).toBeUndefined();
    expect(PrivilegedSchemeRegistry.DEFAULT_SCHEMES).toHaveLength(5);

    const secondSpy = vi.fn();
    new PrivilegedSchemeRegistry({ registerSchemesAsPrivileged: secondSpy }).register();
    const [secondRegistered] = secondSpy.mock.calls[0] as [CustomScheme[]];
    expect(secondRegistered).toHaveLength(5);
    expect(secondRegistered.find((entry) => entry.scheme === 'sulla-files-preview')?.privileges).toEqual({
      secure:          true,
      standard:        true,
      supportFetchAPI: true,
      corsEnabled:     true,
    });
  });

  // Story: Jonathon's internal Electron.protocol.handle URLs are recognized case-insensitively while external and lookalike URLs are never misclassified
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/TASKS.md (live repro on efaa11235e)
  // Catches: missed internal scheme bypasses (causing ERR_UNEXPECTED) or false positives on lookalike/web schemes
  it('identifies internal protocol URLs case-insensitively and rejects external, empty, and lookalike URLs', () => {
    const internalUrls = [
      'app://index.html',
      'APP://./index.html',
      'sulla-files-media://tok/image.png',
      'SULLA-FILES-MEDIA://tok/video.mp4',
      'sulla-files-preview://tok/index.html',
      'Sulla-Files-Preview://tok/data.json',
      'x-sulla-extension://ext-id/popup.html',
      'X-SULLA-EXTENSION://ext-id/page.html',
    ];
    for (const url of internalUrls) {
      expect(PrivilegedSchemeRegistry.isInternalProtocolUrl(url), `expected internal: ${ url }`).toBe(true);
    }

    const nonInternalUrls = [
      '',
      'http://localhost:3000/page',
      'https://example.com/data.json',
      'file:///tmp/dashboard.html',
      'app-other://index.html',
      'sulla-files-preview2://tok/index.html',
      'sulla-files-media-extra://tok/img.png',
      'x-sulla-extension-v2://ext/page.html',
      'https://sulla-files-preview.example/data.json',
      'sulla-files-preview:missing-slashes',
    ];
    for (const url of nonInternalUrls) {
      expect(PrivilegedSchemeRegistry.isInternalProtocolUrl(url), `expected non-internal: ${ url }`).toBe(false);
    }
  });

  // Story: Jonathon's main process registers privileged schemes exactly once before Electron app.whenReady()
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/TASKS.md (live repro on efaa11235e)
  // Why static check: background.ts executes top-level Electron/process side effects on import and cannot be imported in unit tests (same pattern as toolDecisionPortRegistration.spec.ts).
  // Catches: a second Electron.protocol.registerSchemesAsPrivileged call re-introduced in background.ts or any other production module, or registration moved after app.whenReady()
  it('wires PrivilegedSchemeRegistry in background.ts before app.whenReady() with zero duplicate registerSchemesAsPrivileged calls across production code', () => {
    const backgroundSource = stripJsComments(readFileSync(path.join(REPO_ROOT, 'background.ts'), 'utf8'));

    expect(backgroundSource).not.toMatch(/\bregisterSchemesAsPrivileged\s*\(/);

    const registryCallIndex = backgroundSource.search(/new\s+PrivilegedSchemeRegistry\s*\([^)]*\)\s*\.register\s*\(/);
    const whenReadyIndex = backgroundSource.indexOf('app.whenReady(');
    expect(registryCallIndex).toBeGreaterThan(-1);
    expect(whenReadyIndex).toBeGreaterThan(-1);
    expect(registryCallIndex).toBeLessThan(whenReadyIndex);

    const trackedTsFiles = execFileSync('git', ['ls-files', '-z', '--', '*.ts'], {
      cwd:       REPO_ROOT,
      encoding:  'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
      .split('\0')
      .filter(Boolean)
      .filter((relPath) => !relPath.includes('/') || relPath.startsWith('pkg/sulla-desktop/'))
      .filter((relPath) => !/\.(spec|test)\.ts$/.test(relPath) && !relPath.includes('/__tests__/'))
      .filter((relPath) => relPath !== 'pkg/sulla-desktop/main/PrivilegedSchemeRegistry.ts');

    expect(trackedTsFiles.length).toBeGreaterThan(0);

    const offendingCallSites: string[] = [];
    for (const relPath of trackedTsFiles) {
      const stripped = stripJsComments(readFileSync(path.join(REPO_ROOT, relPath), 'utf8'));
      if (/\bregisterSchemesAsPrivileged\s*\(/.test(stripped)) {
        offendingCallSites.push(relPath);
      }
    }

    expect(offendingCallSites).toEqual([]);
  });
});
