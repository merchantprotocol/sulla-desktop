// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Enforces the byte-based cap for responsive live editing of text documents. */
export class DocumentTextEditingPolicy {
  static readonly liveByteLimit = 8 * 1024 * 1024;

  isOverLiveLimit(source:string):boolean {
    return new TextEncoder().encode(source).byteLength > DocumentTextEditingPolicy.liveByteLimit;
  }

  shouldUseSourceOnly(source:string,validUtf8:boolean,mixedLineEndings:boolean):boolean {
    return !validUtf8||this.isOverLiveLimit(source)||mixedLineEndings;
  }

  isReadOnly(source:string,options:{validUtf8:boolean;mixedLineEndings:boolean;liveEditingBlocked:boolean;canEdit?:boolean}):boolean {
    return this.shouldUseSourceOnly(source,options.validUtf8,options.mixedLineEndings)||options.liveEditingBlocked||options.canEdit===false;
  }
}
