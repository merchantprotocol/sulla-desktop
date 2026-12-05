// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/// <reference path="../typings/buildIdentity.d.ts" />

/** Small presentation helper for showing the build SHA alongside the release version. */
export class BuildIdentityDisplay {
  constructor(private readonly commitSha: string = typeof __SULLA_BUILD_COMMIT__ === 'string' ? __SULLA_BUILD_COMMIT__ : 'unknown') {}

  get shortSha(): string {
    return this.commitSha === 'unknown' ? 'unknown' : this.commitSha.slice(0, 7);
  }

  get fullShaTooltip(): string {
    return this.commitSha === 'unknown' ? 'Build commit unavailable' : `Full build commit: ${ this.commitSha }`;
  }

  withVersion(version: string): string {
    return `${ version } · ${ this.shortSha }`;
  }
}
