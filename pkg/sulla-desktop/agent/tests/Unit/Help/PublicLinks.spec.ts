// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc, licensed under the GPL-2.0-or-later (LICENSE).
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { PublicLinks } from '@pkg/config/publicLinks';

class UserFacingLinkSources {
  private readonly root = path.resolve(__dirname, '../../../../../..');

  // Files that hold user-facing link literals the app opens for the user.
  readonly files = [
    'pkg/sulla-desktop/main/mainmenu.ts',
    'pkg/sulla-desktop/main/tray.ts',
    'pkg/sulla-desktop/main/trayPanel/panel.js',
    'pkg/sulla-desktop/config/help.ts',
    'pkg/sulla-desktop/components/UpdateStatus.vue',
    'pkg/sulla-desktop/assets/translations/en-us.yaml',
    'pkg/sulla-desktop/main/update/UpdateManager.ts',
  ];

  // Pages that returned 404 in the 1.9.0 acceptance run (B2).
  readonly retired = [
    'https://sulladesktop.com/docs',
    'https://sulladesktop.com/release-notes',
    'https://sulladesktop.com/eula',
  ];

  read(file: string): string {
    return fs.readFileSync(path.join(this.root, file), 'utf8');
  }

  sulladesktopUrls(file: string): string[] {
    const body = this.read(file).split('\n').slice(3).join('\n'); // skip license header

    return [...body.matchAll(/https:\/\/(?:[a-z]+\.)?sulladesktop\.com[^\s'"`<)]*/g)].map(m => m[0].replace(/[.,]+$/, ''));
  }
}

const sources = new UserFacingLinkSources();

describe('PublicLinks (Help, Release Notes, terms, install docs)', () => {
  it('uses only known-good public pages in user-facing link sources', () => {
    const allowed = new Set(PublicLinks.all());

    for (const file of sources.files) {
      for (const url of sources.sulladesktopUrls(file)) {
        expect(allowed.has(url), `${ file } links ${ url }, which is not in PublicLinks`).toBe(true);
      }
    }
  });

  it('never links the retired pages that returned 404', () => {
    for (const file of sources.files) {
      const body = sources.read(file);

      for (const dead of sources.retired) {
        expect(body.includes(`${ dead }'`) || body.includes(`${ dead }"`) || body.includes(`${ dead }/`), `${ file } still links ${ dead }`).toBe(false);
      }
    }
  });

  // Live check: SULLA_CHECK_LIVE_LINKS=1 yarn test:agent PublicLinks
  it.runIf(process.env.SULLA_CHECK_LIVE_LINKS === '1')('every public link answers 200 live', async() => {
    for (const url of PublicLinks.all()) {
      const response = await fetch(url, { redirect: 'follow' });

      expect(response.status, url).toBe(200);
    }
  }, 60_000);
});
