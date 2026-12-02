// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { CanonicalCodingManagerPromptReader, CODING_MANAGER_PROMPT_PATH } from '../../../services/CanonicalCodingManagerPromptReader';

const syntheticPrompt = 'SYNTHETIC APPROVED CODING-MANAGER PROMPT — fixture only';
const snapshot = () => ({
  collectionId: 'collection-fixture',
  fileId: 'file-fixture',
  path: CODING_MANAGER_PROMPT_PATH,
  publishedVersionId: 'published-version-fixture',
  activeOccurrenceId: 'active-occurrence-fixture',
  receipt: {
    decisionId: 'decision-fixture',
    requestId: 'request-fixture',
    reviewedPublishedVersionId: null,
    reviewedOccurrenceId: 'reviewed-occurrence-fixture',
    activeOccurrenceId: 'active-occurrence-fixture',
  },
  contentBase64: Buffer.from(syntheticPrompt, 'utf8').toString('base64'),
});

describe('CanonicalCodingManagerPromptReader', () => {
  // risk: prompt integrity — only immutable bytes paired with a complete Files receipt may replace prompt.md.
  it('returns the exact Files snapshot after a successful Manage-authorized receipt read', async() => {
    const request = vi.fn(async() => new Response(JSON.stringify(snapshot()), { status: 200 }));
    const reader = new CanonicalCodingManagerPromptReader({ request });

    const result = await reader.read({ agent_id: 'coding-manager', thread_id: 'fresh-thread' });

    expect(request).toHaveBeenCalledWith('/v1/system/coding-manager-prompt/publication', {
      agent_id: 'coding-manager', thread_id: 'fresh-thread',
    }, expect.objectContaining({ method: 'GET', cache: 'no-store' }));
    expect(result).toMatchObject({
      fileId: 'file-fixture', publishedVersionId: 'published-version-fixture',
      decisionId: 'decision-fixture', requestId: 'request-fixture', content: syntheticPrompt,
    });
    expect(Object.isFrozen(result)).toBe(true);
  });

  it.each([
    ['unsupported old Files server', async() => new Response('{}', { status: 404 })],
    ['Manage denial', async() => { throw new Error('Files Manage denied') }],
    ['missing receipt', async() => new Response(JSON.stringify({ ...snapshot(), receipt: undefined }), { status: 200 })],
    ['wrong canonical path', async() => new Response(JSON.stringify({ ...snapshot(), path: 'Use Cases/agents/other/prompt.md' }), { status: 200 })],
    ['occurrence mismatch', async() => new Response(JSON.stringify({ ...snapshot(), receipt: { ...snapshot().receipt, activeOccurrenceId: 'stale-occurrence' } }), { status: 200 })],
    ['invalid base64 bytes', async() => new Response(JSON.stringify({ ...snapshot(), contentBase64: '%%%not-base64%%%' }), { status: 200 })],
  ])('fails closed to baseline for %s', async(_case, response) => {
    // risk: authorization and prompt integrity — unsupported, denied or malformed snapshots must never reach the model.
    const reader = new CanonicalCodingManagerPromptReader({ request: vi.fn(response) });
    await expect(reader.read({ agent_id: 'coding-manager', thread_id: 'fresh-thread' })).resolves.toBeNull();
  });
});
