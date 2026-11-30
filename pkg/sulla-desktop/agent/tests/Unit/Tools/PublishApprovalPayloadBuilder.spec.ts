// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { PublishApprovalPayloadBuilder } from '../../../tools/files/PublishApprovalPayloadBuilder';

describe('PublishApprovalPayloadBuilder item labels', () => {
  it('sanitizes the fallback file id before returning an approval payload', async() => {
    // risk: privacy and UI safety — an untrusted file id must not leak control characters, markup, or token query values into approval cards.
    const builder = new PublishApprovalPayloadBuilder();
    const fileId = [
      'bad\u0000id',
      '<img onerror="alert(1)">',
      'https://files.example.test/draft?token=fixture-token',
      'x'.repeat(120),
    ].join(' ');

    const payload = await builder.build({
      requestId: 'request-1',
      fileId,
      versionId: 'version-1',
      path: '',
      publishedVersionId: null,
      reason: null,
    });

    expect(payload.itemName).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(payload.itemName).not.toContain('<');
    expect(payload.itemName).not.toContain('onerror');
    expect(payload.itemName).not.toContain('fixture-token');
    expect(payload.itemName).toContain('https://files.example.test/draft');
    expect(payload.itemName.length).toBeLessThanOrEqual(80);
    expect(payload.itemName).toMatch(/…$/);
  });

  it('uses a neutral label when sanitizing a hostile file name removes it entirely', async() => {
    // risk: privacy and UI safety — do not fall back to the raw file id after a name is sanitized to empty.
    const builder = new PublishApprovalPayloadBuilder();

    const payload = await builder.build({
      requestId: 'request-2',
      fileId: 'raw-id-must-not-leak',
      versionId: 'version-2',
      path: 'drafts/<img onerror>.md',
      publishedVersionId: null,
      reason: null,
    });

    expect(payload.itemName).toBe('Untitled file');
    expect(payload.itemName).not.toContain('raw-id-must-not-leak');
  });

  it('does not restore a raw id when the file name sanitizes to an empty string', async() => {
    // risk: privacy and UI safety — the final fallback must not bypass label sanitization after control-only names collapse to empty.
    const builder = new PublishApprovalPayloadBuilder();
    const fileId = 'raw\u0000<img onerror="alert(1)"> https://files.example.test/draft?token=fixture-token';

    const payload = await builder.build({
      requestId: 'request-4',
      fileId,
      versionId: 'version-4',
      path: 'drafts/\u0000\u0007',
      publishedVersionId: null,
      reason: null,
    });

    expect(payload.itemName).toBe('Untitled file');
    expect(payload.itemName).not.toContain(fileId);
    expect(payload.itemName).not.toContain('fixture-token');
  });

  it('preserves an ordinary titled file name', async() => {
    const builder = new PublishApprovalPayloadBuilder();

    const payload = await builder.build({
      requestId: 'request-3',
      fileId: 'safe-id',
      versionId: 'version-3',
      path: 'drafts/Release Notes.md',
      publishedVersionId: null,
      reason: null,
    });

    expect(payload.itemName).toBe('Release Notes');
  });
});
