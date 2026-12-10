// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Decides where one streamed assistant reply splits into visible bubbles.
 *
 * Continuous model text stays in one segment. Only visible tool work (a tool
 * call or result, a file patch) between pieces of text closes a segment.
 * Provider message boundaries, thinking and status activity never close it;
 * a provider boundary only asks for a paragraph break before the next text.
 *
 * Each segment has an internal id, rotated when it closes. Container streams
 * expose that id directly; BaseNode maps it to main's call-scoped id plus a
 * monotonically increasing replySegment for missed-close recovery.
 */
export interface StreamSegmentCheckpoint {
  segmentId: string;
  segmentHasText: boolean;
  paragraphBreakPending: boolean;
  visibleIds: string[];
}

export class StreamSegmentPolicy {
  private static readonly PARAGRAPH_BREAK = '\n\n';

  private segmentId: string;
  private segmentHasText = false;
  private paragraphBreakPending = false;
  private readonly visibleIds: string[] = [];

  constructor(private readonly createId: () => string) {
    this.segmentId = createId();
  }

  /** Id of the segment the next text belongs to. */
  get currentSegmentId(): string { return this.segmentId; }

  /** Whether the open segment has received non-blank text. */
  get hasOpenText(): boolean { return this.segmentHasText; }

  /** Ids of segments that reached the transcript, in order. */
  get visibleSegmentIds(): readonly string[] { return this.visibleIds; }

  /** Stable zero-based segment number for the current visible bubble. */
  get currentSegmentIndex(): number {
    const visibleIndex = this.visibleIds.indexOf(this.segmentId);
    return visibleIndex === -1 ? this.visibleIds.length : visibleIndex;
  }

  /**
   * Segment number the reply's final sentinel names: the open bubble when it
   * reached the transcript, otherwise the last visible bubble (text before a
   * trailing tool is still the end of the answer).
   */
  get finalSegmentIndex(): number {
    const visibleIndex = this.visibleIds.indexOf(this.segmentId);
    return visibleIndex === -1 ? Math.max(0, this.visibleIds.length - 1) : visibleIndex;
  }

  /** Save state so a provider can roll back one explicitly abandoned response. */
  checkpoint(): StreamSegmentCheckpoint {
    return {
      segmentId: this.segmentId,
      segmentHasText: this.segmentHasText,
      paragraphBreakPending: this.paragraphBreakPending,
      visibleIds: [...this.visibleIds],
    };
  }

  /** Restore the stream cursor after discarding an explicitly abandoned response. */
  restore(checkpoint: StreamSegmentCheckpoint): void {
    this.segmentId = checkpoint.segmentId;
    this.segmentHasText = checkpoint.segmentHasText;
    this.paragraphBreakPending = checkpoint.paragraphBreakPending;
    this.visibleIds.splice(0, this.visibleIds.length, ...checkpoint.visibleIds);
  }

  /** Text to place before `token` in the open segment (a paragraph break after a provider boundary). */
  prefixFor(token: string, currentText = ''): string {
    if (!token) return '';
    let prefix = '';
    if (this.paragraphBreakPending && token.trim()) {
      this.paragraphBreakPending = false;
      const trailingBreaks = currentText.match(/(?:\r?\n[ \t]*)+$/)?.[0] ?? '';
      const leadingBreaks = token.match(/^[ \t]*(?:\r?\n[ \t]*)+/)?.[0] ?? '';
      const existingBreakCount = Math.min(2, (trailingBreaks.match(/\r?\n/g) ?? []).length +
        (leadingBreaks.match(/\r?\n/g) ?? []).length);
      const missingBreakCount = Math.max(0, 2 - existingBreakCount);
      prefix = missingBreakCount === 2 ? StreamSegmentPolicy.PARAGRAPH_BREAK : '\n'.repeat(missingBreakCount);
    }
    if (token.trim()) this.segmentHasText = true;
    return prefix;
  }

  /** The provider finished one of its messages; the reply itself continues. */
  providerBoundary(): void {
    if (this.segmentHasText) this.paragraphBreakPending = true;
  }

  /** Whether an activity of this kind is visible tool work that closes the segment. */
  isToolActivity(reportingActivity?: 'status' | 'tool'): boolean {
    return reportingActivity === 'tool';
  }

  /**
   * Visible tool work happened. Returns true when an open text segment must
   * close now; the caller completes the current id before the policy rotates it.
   */
  toolWork(): boolean {
    this.paragraphBreakPending = false;
    return this.segmentHasText;
  }

  /** The caller has completed the current segment: start a fresh one with a new id. */
  rotate(): void {
    this.segmentId = this.createId();
    this.segmentHasText = false;
    this.paragraphBreakPending = false;
  }

  /** Record that the current segment's text reached the transcript. */
  markVisible(): void {
    if (!this.visibleIds.includes(this.segmentId)) this.visibleIds.push(this.segmentId);
  }
}
