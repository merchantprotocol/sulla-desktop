// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { PublishApprovalPayloadBuilder } from '../../../tools/files/PublishApprovalPayloadBuilder';

describe('PublishApprovalPayloadBuilder item labels', () => {
  it('uses a neutral fallback instead of exposing the raw file id when the path is empty', async() => {
    // risk: privacy — a missing path must never surface an opaque or attacker-controlled file id in the approval label.
    const builder = new PublishApprovalPayloadBuilder();
    const fileId = 'raw-id-123';

    const payload = await builder.build({
      requestId: 'request-1',
      fileId,
      versionId: 'version-1',
      path: '',
      publishedVersionId: null,
      reason: null,
    });

    expect(payload.itemName).toBe('Untitled file');
    expect(payload.itemName).not.toContain(fileId);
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

  it('removes query parameters with encoded or common secret names', async() => {
    // risk: privacy — encoded token keys and common credential parameters must not leak values into approval labels.
    const builder = new PublishApprovalPayloadBuilder();
    const privateValues = [
      'encoded-token-value', 'client-secret-value', 'refresh-token-value',
      'access-token-value', 'api-key-value', 'secret-value', 'password-value', 'signature-value', 'sig-value', 'code-value',
    ];

    const payload = await builder.build({
      requestId: 'request-5',
      fileId: 'safe-id',
      versionId: 'version-5',
      path: 'drafts/Report?%74oken=encoded-token-value&client_secret=client-secret-value&refresh_token=refresh-token-value&access_token=access-token-value&api_key=api-key-value&secret=secret-value&password=password-value&signature=signature-value&sig=sig-value&code=code-value',
      publishedVersionId: null,
      reason: null,
    });

    expect(payload.itemName).toBe('Report');
    for (const value of privateValues) expect(payload.itemName).not.toContain(value);
  });

  it('strips malformed tags that never close', async() => {
    // risk: UI safety — malformed agent-authored markup cannot survive into approval labels.
    const builder = new PublishApprovalPayloadBuilder();

    const payload = await builder.build({
      requestId: 'request-6',
      fileId: 'safe-id',
      versionId: 'version-6',
      path: 'drafts/<img src=x onerror=alert(1).md',
      publishedVersionId: null,
      reason: null,
    });

    expect(payload.itemName).toBe('Untitled file');
    expect(payload.itemName).not.toContain('onerror');
  });
});
