// SPDX-License-Identifier: GPL-2.0-or-later

export interface TeamsModelPin { provider: string; model: string }
export interface TeamsDraftHead { publishedVersionId: string; expectedVersionId: string }
export interface TeamsDraftChanges { enabled?: boolean; canCall?: readonly string[]; model?: TeamsModelPin }
export interface TeamsDraftWrite {
  slug: string;
  head: TeamsDraftHead;
  idempotencyKey: string;
  changes: TeamsDraftChanges;
}
export interface TeamsDraftPair { fileId: string; versionId: string }
export type TeamsDraftReceipt =
  | { status: 'draft'; fileId: string; versionId: string }
  | { status: 'unchanged' }
  | { status: 'failed'; message: string; retryable: boolean };
export interface TeamsPublishReceipt { decisionId: string; status: string }
export interface TeamsEditBridge {
  write(input: TeamsDraftWrite): Promise<TeamsDraftReceipt>;
  request(items: TeamsDraftPair[]): Promise<TeamsPublishReceipt>;
}
