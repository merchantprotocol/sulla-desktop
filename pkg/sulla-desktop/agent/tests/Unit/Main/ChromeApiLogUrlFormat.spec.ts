// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app:             { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false },
  WebContentsView: vi.fn(),
  default:         {
    app:             { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false },
    WebContentsView: vi.fn(),
  },
}));

import { ChromeApiService } from '@pkg/main/chromeApi/ChromeApiService';

describe('ChromeApiService.formatUrlForLog', () => {
  it('summarizes large data URLs without logging the embedded payload', () => {
    const payload = 'A'.repeat(100_000);
    const url = `data:text/html;base64,${ payload }`;
    const formatted = ChromeApiService.formatUrlForLog(url);

    expect(formatted).toBe('data:text/html;base64,<100000 chars>');
    expect(formatted).not.toContain('AAAA');
  });

  it('preserves normal URLs within the length limit', () => {
    const url = 'https://example.com/dashboard?tab=overview';

    expect(ChromeApiService.formatUrlForLog(url)).toBe(url);
  });

  it('truncates oversized non-data URLs with their full length', () => {
    const url = `https://example.com/${ 'x'.repeat(250) }`;
    const formatted = ChromeApiService.formatUrlForLog(url);

    expect(formatted).toBe(`${ url.slice(0, 200) }... (${ url.length } chars)`);
  });

  it('handles uppercase DATA: prefixes and comma-less data URLs safely', () => {
    const payload = 'B'.repeat(500);

    expect(ChromeApiService.formatUrlForLog(`DATA:text/plain,${ payload }`)).toBe('DATA:text/plain,<500 chars>');
    expect(ChromeApiService.formatUrlForLog(`data:${ 'C'.repeat(250) }`)).toBe(`data:${ 'C'.repeat(195) }... (255 chars)`);
    expect(ChromeApiService.formatUrlForLog(`data:${ 'D'.repeat(250) },payload`)).toBe(`data:${ 'D'.repeat(195) }...<7 chars>`);
  });
});
