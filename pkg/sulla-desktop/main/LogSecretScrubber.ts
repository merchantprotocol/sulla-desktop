// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Scrubs recognizable credentials from historical command, message, and result text on read. */
export class LogSecretScrubber {
  scrub(value: string): string {
    let text = value
      .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, '[REDACTED PRIVATE KEY]')
      .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/@\s:]+:[^/@\s]+@/gi, '$1[REDACTED]@')
      .replace(/\bauthorization\s*:\s*(?:bearer|basic)\s+[^\s,;]+/gi, 'Authorization: [REDACTED]')
      .replace(/\bauthorization\s*:\s*[^\s,;]+/gi, 'Authorization: [REDACTED]')
      .replace(/\bbearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
      .replace(/\b(?:ghp|gho|ghs)_[A-Za-z0-9_]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED TOKEN]')
      .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/gi, '[REDACTED TOKEN]')
      .replace(/\bxox[a-z0-9]*-[A-Za-z0-9-]{10,}\b/gi, '[REDACTED TOKEN]')
      .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED TOKEN]')
      .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED JWT]')
      .replace(/\b((?:password|passwd|pwd|token|secret|api[_-]?key)\b["']?\s*[:=]\s*)(["'])(.*?)\2/gi, '$1$2[REDACTED]$2')
      .replace(/\b((?:password|passwd|pwd|token|secret|api[_-]?key)\b["']?\s*[:=]\s*)(?!\[REDACTED\])[^\s,;)}\]]+/gi, '$1[REDACTED]');
    return text;
  }
}
