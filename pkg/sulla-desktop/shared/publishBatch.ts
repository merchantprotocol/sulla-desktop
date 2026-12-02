// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export type PublishBatchSelection = { fileId: string; versionId: string };
export type PublishBatchItem = PublishBatchSelection & { path: string; publishedVersionId: string | null };
export type PublishBatchResult =
  | { state: 'published' }
  | { state: 'failed'; error: string; retryable: boolean };
export type PublishBatch = {
  authorityId: string;
  items: PublishBatchItem[];
  results: Record<string, PublishBatchResult>;
};
