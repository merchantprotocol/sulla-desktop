// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface DiagnosticLogBackupIdentity {
  basename: string;
  segmentId: string;
  device: number;
  inode: number;
  sizeBytes: number;
  modifiedAtMs: number;
}

/** Applies the legacy per-topic backup count to explicitly owned application logs. */
export class DiagnosticLogBackupPolicy {
  constructor(
    private readonly applicationLogNames: readonly string[],
    private readonly defaultMaxBackupCount: number,
  ) {}

  isOverflow(
    category: string,
    candidate: DiagnosticLogBackupIdentity,
    segments: readonly DiagnosticLogBackupIdentity[],
    maxBackupCount = this.defaultMaxBackupCount,
  ): boolean {
    if (category !== 'application-logs' || !this.applicationLogNames.includes(candidate.basename)
      || !Number.isSafeInteger(maxBackupCount) || maxBackupCount < 1) return false;

    const topicSegments = segments.filter(segment => segment.basename === candidate.basename)
      .sort((left, right) => left.segmentId.localeCompare(right.segmentId));
    const overflowCount = Math.max(0, topicSegments.length - maxBackupCount);
    return topicSegments.slice(0, overflowCount).some(segment => this.sameIdentity(segment, candidate));
  }

  overflowCandidates(
    category: string,
    allSegments: readonly DiagnosticLogBackupIdentity[],
    expirableSegments: readonly DiagnosticLogBackupIdentity[],
    maxBackupCount = this.defaultMaxBackupCount,
  ): DiagnosticLogBackupIdentity[] {
    if (category !== 'application-logs' || !Number.isSafeInteger(maxBackupCount) || maxBackupCount < 1) return [];

    const expirable = new Set(expirableSegments.map(segment => this.identityKey(segment)));
    const overflow: DiagnosticLogBackupIdentity[] = [];
    for (const basename of this.applicationLogNames) {
      const topicSegments = allSegments.filter(segment => segment.basename === basename)
        .sort((left, right) => left.segmentId.localeCompare(right.segmentId));
      const overflowCount = Math.max(0, topicSegments.length - maxBackupCount);
      for (const segment of topicSegments.slice(0, overflowCount)) {
        if (expirable.has(this.identityKey(segment))) overflow.push(segment);
      }
    }
    return overflow;
  }

  sameIdentity(left: DiagnosticLogBackupIdentity, right: DiagnosticLogBackupIdentity): boolean {
    return left.basename === right.basename && left.segmentId === right.segmentId && left.device === right.device
      && left.inode === right.inode && left.sizeBytes === right.sizeBytes && left.modifiedAtMs === right.modifiedAtMs;
  }

  private identityKey(identity: DiagnosticLogBackupIdentity): string {
    return `${ identity.basename }\0${ identity.segmentId }\0${ identity.device }\0${ identity.inode }\0${ identity.sizeBytes }\0${ identity.modifiedAtMs }`;
  }
}
