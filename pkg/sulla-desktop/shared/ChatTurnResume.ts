// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Renderer pull request for durable turns awaiting a post-restart retry. */
export interface ResumeSnapshotRequest {
  type: 'resume_snapshot';
  data: { threadId: string };
}

/** Backend snapshot item; sendId is the stable id used by the normal send path. */
export interface ResumeSnapshotTurn {
  sendId: string;
  threadId: string;
  message: string;
  triggerType: string;
  inputSource?: string;
  metadata: Record<string, unknown>;
  acceptSeq: number;
  createdAt: string;
  resumeAttempts: number;
  stale: boolean;
  status?: 'requeued' | 'failed';
  lastError?: string;
}

export interface ResumeSnapshotResponse {
  type: 'resume_snapshot_result';
  data: { threadId: string; turns: ResumeSnapshotTurn[]; failedTurns?: ResumeSnapshotTurn[] };
}
