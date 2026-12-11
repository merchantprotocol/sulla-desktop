// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

const MAX_TOOL_PAYLOAD_BYTES = 16 * 1024;
const TOOL_PAYLOAD_HEAD_BYTES = 8 * 1024;

const pointerFor = (payload: unknown): string | undefined => {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload ?? '');
  const pointer = serialized.match(/(?:sulla-file:\/\/|sulla-artifact:\/\/|conversation-log:\/\/)[^\s<>"']+/)?.[0];
  return pointer && Buffer.byteLength(pointer, 'utf8') <= 1024 ? pointer : undefined;
};

export function truncateToolPayload(payload: string, source: unknown): string {
  const payloadBytes = Buffer.from(payload, 'utf8');
  if (payloadBytes.byteLength <= MAX_TOOL_PAYLOAD_BYTES) return payload;

  let head = payloadBytes.subarray(0, TOOL_PAYLOAD_HEAD_BYTES).toString('utf8');
  while (Buffer.byteLength(head, 'utf8') > TOOL_PAYLOAD_HEAD_BYTES) head = head.slice(0, -1);
  const pointer = pointerFor(source);
  const reference = pointer ? ` reference=${ pointer }` : '';
  return `${ head }\n[truncated originalBytes=${ payloadBytes.byteLength }${ reference }]`;
}
