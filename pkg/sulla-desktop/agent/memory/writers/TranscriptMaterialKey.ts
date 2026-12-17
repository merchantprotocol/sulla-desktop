// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * The material key of a job thread whose only record is its transcript in
 * agent_transcript_messages (sub-agent, manager and worker threads). Writers
 * use it where a tab thread uses its conversation_history id: as the
 * bookmark key and as source_conversation_id on every write. Its seqs are
 * agent_transcript_messages ids, so the prefix keeps transcript bookmarks
 * apart from conversation_messages seqs of the same thread.
 */
export class TranscriptMaterialKey {
  static readonly PREFIX = 'transcript:';

  static forThread(threadId: string): string {
    return `${ TranscriptMaterialKey.PREFIX }${ threadId }`;
  }

  static isTranscript(key: string): boolean {
    return String(key || '').startsWith(TranscriptMaterialKey.PREFIX);
  }

  /** The thread id of a transcript key, or null when the key is not one. */
  static threadIdOf(key: string): string | null {
    if (!TranscriptMaterialKey.isTranscript(key)) return null;
    const threadId = key.slice(TranscriptMaterialKey.PREFIX.length).trim();

    return threadId || null;
  }
}
